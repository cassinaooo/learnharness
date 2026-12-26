import { clickAudio } from "./audio.ts";
import { formatFingering, type Finger, type Fingering, type Hand, type OptionalFingering } from "./fingering.ts";
import { noteName, type MidiEvent, type MidiHub } from "./midi.ts";

const SVG = "http://www.w3.org/2000/svg";
const BLACK = new Set([1, 3, 6, 8, 10]);

export const KEY_WHITE_W = 24;
export const KEY_WHITE_H = 92;
export const KEY_BLACK_W = KEY_WHITE_W;
export const KEY_BLACK_H = 56;
/** Uniform falling-note, ghost, and finger badge sizes across equal-width white and black keys. */
const NOTE_BAR_W = KEY_WHITE_W - 4.4;
const GHOST_BAR_W = KEY_WHITE_W - 6.8;
const FINGER_BADGE_R = 7;

/** Timing threshold (ms) for a crisp "perfect" dead-on hit bloom. */
export const PERFECT_HIT_MS = 35;

export type HitQuality = "perfect" | "good" | "wrong";

export interface KeyGeom {
  note: number;
  x: number;
  w: number;
  h: number;
  black: boolean;
  cx: number;
}

export interface KeyboardLayout {
  from: number;
  to: number;
  totalW: number;
  height: number;
  keys: KeyGeom[];
  byNote: Map<number, KeyGeom>;
  octaves: number[];
}

/** Shared piano geometry used by both standalone SVG monitor and Unified Canvas 2D Dual-Deck. */
export function computeKeyboardLayout(rawFrom = 48, rawTo = 72): KeyboardLayout {
  let from = Math.max(0, Math.min(127, Math.floor(rawFrom)));
  let to = Math.max(from, Math.min(127, Math.floor(rawTo)));
  if (BLACK.has(from % 12)) from = Math.max(0, from - 1);
  if (BLACK.has(to % 12)) to = Math.min(127, to + 1);
  const whites: number[] = [];
  for (let n = from; n <= to; n++) if (!BLACK.has(n % 12)) whites.push(n);
  const index = new Map(whites.map((n, i) => [n, i]));
  const keys: KeyGeom[] = [];
  const octaves: number[] = [];
  whites.forEach((note, i) => {
    const x = i * KEY_WHITE_W;
    keys.push({ note, x, w: KEY_WHITE_W, h: KEY_WHITE_H, black: false, cx: x + KEY_WHITE_W / 2 });
    if (note % 12 === 0 && i > 0) octaves.push(x);
  });
  for (let n = from; n <= to; n++) {
    if (!BLACK.has(n % 12)) continue;
    const left = index.get(n - 1);
    if (left === undefined) continue;
    const x = (left + 1) * KEY_WHITE_W - KEY_BLACK_W / 2;
    keys.push({ note: n, x, w: KEY_BLACK_W, h: KEY_BLACK_H, black: true, cx: x + KEY_BLACK_W / 2 });
  }
  const byNote = new Map(keys.map((k) => [k.note, k]));
  return { from, to, totalW: Math.max(KEY_WHITE_W, whites.length * KEY_WHITE_W), height: KEY_WHITE_H, keys, byNote, octaves };
}

export interface KeyHighlight {
  note: number;
  hand?: Hand;
  finger?: Finger;
}

export interface KeyboardOptions {
  from?: number;
  to?: number;
  /** Notes to mark as targets (plain MIDI numbers or hand+finger annotated). */
  highlight?: Array<number | KeyHighlight>;
  /** Finger badges to show on keys keyed by MIDI note. */
  fingers?: Record<number, Fingering>;
  /** Show held input notes (default true). */
  live?: boolean;
  /** Clicking a key plays it on the output (default true). */
  playable?: boolean;
  channel?: number;
  onNote?: (event: { type: "noteon" | "noteoff"; note: number; velocity: number; source: "screen" | "midi" }) => void;
}

export interface KeyboardHandle {
  update(options: Partial<KeyboardOptions>): void;
  /** Mark notes as pressed independently of input (e.g. demo/example playback). */
  press(note: number, on: boolean, meta?: { hand?: Hand; finger?: Finger; velocity?: number }): void;
  /** Trigger a short timing-graded visual flash on one key. */
  flash(note: number, quality: HitQuality, velocity?: number): void;
  clearPressed(): void;
  dispose(): void;
}

interface KeyDom {
  rect: SVGRectElement;
  badgeGroup: SVGGElement;
  badgeText: SVGTextElement;
}

/** Standalone SVG piano widget (used in MIDI Practice monitor & custom modules). */
export function mountKeyboard(container: HTMLElement, hub: MidiHub, initial: KeyboardOptions, signal: AbortSignal): KeyboardHandle {
  let options: KeyboardOptions = { from: 48, to: 72, highlight: [], live: true, playable: true, ...initial };
  const held = new Map<number, number>();
  const pressed = new Map<number, { hand?: Hand; finger?: Finger; velocity: number }>();
  const flashes = new Map<number, { quality: HitQuality; timer: ReturnType<typeof setTimeout> }>();
  const root = document.createElement("div");
  root.className = "mp-keyboard";
  container.append(root);
  let keys = new Map<number, KeyDom>();

  const render = () => {
    root.textContent = "";
    keys = new Map();
    const layout = computeKeyboardLayout(options.from ?? 48, options.to ?? 72);
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", `0 0 ${layout.totalW} ${layout.height}`);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.style.maxWidth = `${Math.round(layout.totalW * 1.25)}px`;
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", `Keyboard ${noteName(layout.from)}–${noteName(layout.to)}`);

    const add = (g: KeyGeom) => {
      const rect = document.createElementNS(SVG, "rect");
      rect.setAttribute("x", String(g.x));
      rect.setAttribute("y", "0");
      rect.setAttribute("width", String(g.w));
      rect.setAttribute("height", String(g.h));
      rect.setAttribute("class", g.black ? "mp-key mp-key-black" : "mp-key mp-key-white");
      rect.dataset.note = String(g.note);
      const title = document.createElementNS(SVG, "title");
      title.textContent = noteName(g.note);
      rect.append(title);
      svg.append(rect);

      if (!g.black && g.note % 12 === 0) {
        const label = document.createElementNS(SVG, "text");
        label.setAttribute("x", String(g.cx));
        label.setAttribute("y", String(g.h - 6));
        label.setAttribute("class", "mp-key-label");
        label.textContent = noteName(g.note);
        svg.append(label);
      }

      const badgeGroup = document.createElementNS(SVG, "g");
      badgeGroup.setAttribute("class", "mp-finger-badge");
      badgeGroup.style.display = "none";
      const radius = FINGER_BADGE_R;
      const cy = g.black ? g.h - 11 : g.h - 20;
      const badgeCircle = document.createElementNS(SVG, "circle");
      badgeCircle.setAttribute("cx", String(g.cx));
      badgeCircle.setAttribute("cy", String(cy));
      badgeCircle.setAttribute("r", String(radius));
      const badgeText = document.createElementNS(SVG, "text");
      badgeText.setAttribute("x", String(g.cx));
      badgeText.setAttribute("y", String(cy + 0.5));
      badgeText.setAttribute("class", "mp-finger-digit");
      badgeGroup.append(badgeCircle, badgeText);
      svg.append(badgeGroup);

      keys.set(g.note, { rect, badgeGroup, badgeText });
    };

    for (const g of layout.keys) if (!g.black) add(g);
    for (const g of layout.keys) if (g.black) add(g);
    root.append(svg);
    paint();
  };

  const paint = () => {
    const highlightMap = new Map<number, KeyHighlight>();
    for (const h of options.highlight ?? []) {
      if (typeof h === "number") highlightMap.set(h, { note: h });
      else highlightMap.set(h.note, h);
    }
    const fingerMap = options.fingers ?? {};
    for (const [note, dom] of keys) {
      const { rect, badgeGroup, badgeText } = dom;
      const hl = highlightMap.get(note);
      const pr = pressed.get(note);
      const liveVel = options.live !== false ? held.get(note) : undefined;
      const isHeld = liveVel !== undefined || pr !== undefined;
      const flash = flashes.get(note)?.quality;
      const hand = pr?.hand ?? hl?.hand ?? fingerMap[note]?.hand;
      const finger = pr?.finger ?? hl?.finger ?? fingerMap[note]?.finger;
      const vel = liveVel ?? pr?.velocity ?? 0;
      const velNorm = vel > 0 ? Math.max(0.25, Math.min(1, vel / 127)) : 0;

      rect.classList.toggle("mp-target", Boolean(hl));
      rect.classList.toggle("mp-held", isHeld);
      rect.classList.toggle("mp-hand-r", hand === "R");
      rect.classList.toggle("mp-hand-l", hand === "L");
      rect.classList.toggle("mp-hit-perfect", flash === "perfect");
      rect.classList.toggle("mp-hit-good", flash === "good");
      rect.classList.toggle("mp-hit-wrong", flash === "wrong");
      if (velNorm > 0) rect.style.setProperty("--mp-vel", velNorm.toFixed(2));
      else rect.style.removeProperty("--mp-vel");

      const showBadge = Boolean(finger && (hl || pr || fingerMap[note]));
      if (showBadge && finger) {
        badgeGroup.style.display = "";
        badgeGroup.classList.toggle("mp-hand-r", hand === "R");
        badgeGroup.classList.toggle("mp-hand-l", hand === "L");
        badgeGroup.classList.toggle("mp-badge-active", Boolean(pr));
        badgeText.textContent = String(finger);
      } else {
        badgeGroup.style.display = "none";
      }
    }
  };

  const unsubscribe = hub.onMessage((event: MidiEvent) => {
    if (event.type !== "noteon" && event.type !== "noteoff") return;
    if (event.type === "noteon") held.set(event.note, event.velocity);
    else held.delete(event.note);
    paint();
    options.onNote?.({ type: event.type, note: event.note, velocity: event.velocity, source: "midi" });
  });

  let screenNote: number | null = null;
  const release = () => {
    if (screenNote === null) return;
    const note = screenNote;
    screenNote = null;
    pressed.delete(note);
    paint();
    try { hub.send([0x80 | ((options.channel ?? hub.getSettings().outputChannel) - 1), note, 0]); } catch { /* no output */ }
    options.onNote?.({ type: "noteoff", note, velocity: 0, source: "screen" });
  };
  root.addEventListener("pointerdown", (event) => {
    const target = (event.target as Element).closest?.("[data-note]") as SVGRectElement | null;
    if (!target || options.playable === false) return;
    const note = Number(target.dataset.note);
    release();
    screenNote = note;
    pressed.set(note, { velocity: 100 });
    paint();
    try { hub.send([0x90 | ((options.channel ?? hub.getSettings().outputChannel) - 1), note, 100]); } catch (error) { console.warn("[midi-practice]", error); }
    options.onNote?.({ type: "noteon", note, velocity: 100, source: "screen" });
  });
  window.addEventListener("pointerup", release);
  render();

  const clearFlashes = () => {
    for (const f of flashes.values()) clearTimeout(f.timer);
    flashes.clear();
  };

  const dispose = () => {
    unsubscribe();
    release();
    clearFlashes();
    window.removeEventListener("pointerup", release);
    root.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });
  return {
    update(next) {
      const rerender = (next.from !== undefined && next.from !== options.from) || (next.to !== undefined && next.to !== options.to);
      options = { ...options, ...next };
      if (rerender) render(); else paint();
    },
    press(note, on, meta) {
      if (on) pressed.set(note, { hand: meta?.hand, finger: meta?.finger, velocity: meta?.velocity ?? 100 });
      else pressed.delete(note);
      paint();
    },
    flash(note, quality, velocity) {
      const prev = flashes.get(note);
      if (prev) clearTimeout(prev.timer);
      if (velocity !== undefined && held.has(note)) held.set(note, velocity);
      const durationMs = quality === "perfect" ? 320 : quality === "good" ? 260 : 240;
      const timer = setTimeout(() => { flashes.delete(note); paint(); }, durationMs);
      flashes.set(note, { quality, timer });
      paint();
    },
    clearPressed() { pressed.clear(); clearFlashes(); paint(); },
    dispose,
  };
}

// ── Unified Canvas 2D Dual-Deck (Example + You, Falling Tracks & Juice) ───

export interface TrackEvent {
  note: number;
  beat: number;
  duration: number;
  hand?: Hand;
  finger?: Finger;
  velocity?: number;
}

export interface DualDeckOptions {
  from?: number;
  to?: number;
  events: TrackEvent[];
  bpm: number;
  beatsPerBar?: number;
  lookaheadBeats?: number;
  /** Default true: shows falling-notes highways above both Example and You keybeds. */
  showTrack?: boolean;
  /** Show finger numbers on falling bars and keybed circles (defaults to true when events have finger markings). */
  showFingering?: boolean;
  /** Optional initial click-track state (defaults to saved preference or true). */
  clickTrack?: boolean;
  /** Called whenever the user toggles Click: On / Off in the toolbar. */
  onClickTrackChange?: (enabled: boolean) => void;
  /** Timing tolerance in beats for live hit grading on the You deck (default 0.5). */
  toleranceBeats?: number;
  ignoreOctave?: boolean;
  /** Whether clicking keys on the You keybed sends MIDI out (default true). */
  playable?: boolean;
  channel?: number;
  onLiveHit?: (hit: LiveHitFeedback) => void;
}

export interface LiveHitFeedback {
  note: number;
  quality: HitQuality;
  offsetMs: number | null;
  velocity: number;
  matchedIndex: number | null;
}

export interface DualDeckHandle {
  /** Start synchronized visual playback on both decks anchored at beat 0 = `zeroAtMs`. */
  startPlay(opts: { zeroAtMs: number; mode: "demo" | "exercise"; endBeat?: number }): void;
  /** Freeze active playback at the current beat; returns the paused beat or null if idle. */
  pause(): number | null;
  /** Resume a paused run, optionally holding at the paused beat during a count-in until `resumeAtMs`. */
  resume(opts: { zeroAtMs: number; countInStartMs?: number; resumeAtMs?: number }): void;
  isPaused(): boolean;
  /** Stop visual transport (preserves last ghost markers until reset or next run). */
  stopPlay(): void;
  /** Clear ghost markers, sparks, ripples, and flow aura. */
  reset(): void;
  setShowTrack(show: boolean): void;
  isClickEnabled(): boolean;
  setClickEnabled(enabled: boolean): void;
  updateEvents(events: TrackEvent[], bpm?: number): void;
  dispose(): void;
}

interface GhostMarker {
  note: number;
  hitBeat: number;
  endBeat: number | null;
  quality: HitQuality;
  offsetBeats: number | null;
  velocity: number;
  targetIndex: number | null;
}

interface HitRipple {
  cx: number;
  quality: HitQuality;
  at: number;
  velocity: number;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
}

interface KeyFlash {
  quality: HitQuality;
  at: number;
  duration: number;
  velocity: number;
}

const LANE_LABEL_H = 20;
const EXAMPLE_TRACK_H = 108;
const YOU_TRACK_H = 108;
const EXAMPLE_KB_H = 84;
const YOU_KB_H = 88;
const LANE_GAP = 10;
/** Maximum uniform scale factor so wide windows never stretch the keybed. */
const MAX_DECK_SCALE = 1.25;

/**
 * Unified solid-color hand palette:
 * Identical fill + dark ink digit on falling note bars AND finger circles on keys.
 */
const HAND_PALETTE: Record<Hand, {
  solid: string;
  solidActive: string;
  youTrack: string;
  stroke: string;
  ink: string;
  keyWhite: string;
  keyBlack: string;
  targetWhite: string;
  targetBlack: string;
  glow: string;
}> = {
  R: {
    solid: "#38bdf8",
    solidActive: "#7dd3fc",
    youTrack: "#2989b8",
    stroke: "#38bdf8",
    ink: "#090d16",
    keyWhite: "#38bdf8",
    keyBlack: "#0ea5e9",
    targetWhite: "#d8f1fe",
    targetBlack: "#134e6f",
    glow: "rgba(56, 189, 248, 0.85)",
  },
  L: {
    solid: "#a78bfa",
    solidActive: "#c4b5fd",
    youTrack: "#7e65c9",
    stroke: "#a78bfa",
    ink: "#090d16",
    keyWhite: "#a78bfa",
    keyBlack: "#8b5cf6",
    targetWhite: "#ebe4ff",
    targetBlack: "#432874",
    glow: "rgba(167, 139, 250, 0.85)",
  },
};

const QUALITY_PALETTE: Record<HitQuality, { fill: string; stroke: string; key: string; glow: string; spark: string }> = {
  perfect: { fill: "rgba(52, 211, 153, 0.42)", stroke: "#34d399", key: "#34d399", glow: "rgba(52, 211, 153, 0.95)", spark: "#6ee7b7" },
  good: { fill: "rgba(251, 191, 36, 0.36)", stroke: "#fbbf24", key: "#fbbf24", glow: "rgba(251, 191, 36, 0.82)", spark: "#fde68a" },
  wrong: { fill: "rgba(248, 113, 113, 0.44)", stroke: "#f87171", key: "#f87171", glow: "rgba(248, 113, 113, 0.85)", spark: "#fca5a5" },
};

/**
 * Unified Canvas 2D Dual-Deck Renderer (isotropic 1:1 scaling, solid colors, sharp corners):
 * Renders both Example (top) and You (bottom) keybeds + optional falling-notes
 * tracks, ghosted hit markers, spring key depression, additive bloom halos,
 * hit-seam sparks, damped physics micro-shake, quiet beat pulse, and matched
 * hand+finger notation in one 60–120fps HiDPI canvas loop that idles at 0% CPU.
 */
export function mountDualDeck(container: HTMLElement, hub: MidiHub, initial: DualDeckOptions, signal: AbortSignal): DualDeckHandle {
  let events = initial.events.slice();
  let bpm = initial.bpm;
  const beatsPerBar = Math.max(1, initial.beatsPerBar ?? 4);
  const lookaheadBeats = Math.max(2, initial.lookaheadBeats ?? 4);
  const toleranceBeats = initial.toleranceBeats ?? 0.5;
  const ignoreOctave = initial.ignoreOctave ?? false;
  let showTrack = initial.showTrack !== false;
  const showFingering = initial.showFingering !== undefined
    ? initial.showFingering
    : events.some((e) => e.finger !== undefined);
  const CLICK_STORAGE_KEY = "mp:click-track";
  const readStoredClick = (): boolean | null => {
    try {
      const v = window.localStorage.getItem(CLICK_STORAGE_KEY);
      return v === "on" ? true : v === "off" ? false : null;
    } catch { return null; }
  };
  let clickEnabled = initial.clickTrack !== undefined ? initial.clickTrack : (readStoredClick() ?? true);
  const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;

  const layout = computeKeyboardLayout(initial.from ?? 48, initial.to ?? 72);

  const root = document.createElement("div");
  root.className = "mp-deck";
  container.append(root);

  // Clean header bar: hand legend (L / R) + quiet beat pulse dots + Notes track toggle.
  const bar = document.createElement("div");
  bar.className = "mp-deck-bar";
  const legend = document.createElement("div");
  legend.className = "mp-hand-legend";
  const pill = (hand: Hand, text: string) => {
    const span = document.createElement("span");
    span.className = `mp-legend-item mp-hand-${hand.toLowerCase()}`;
    const dot = document.createElement("span");
    dot.className = "mp-legend-dot";
    span.append(dot, document.createTextNode(text));
    return span;
  };
  const syncLegend = () => {
    legend.textContent = "";
    const hasHands = events.some((e) => e.hand === "L" || e.hand === "R");
    if (showFingering) legend.append(pill("L", "L (1–5)"), pill("R", "R (1–5)"));
    else if (hasHands) legend.append(pill("L", "L"), pill("R", "R"));
  };
  syncLegend();

  const beatStrip = document.createElement("div");
  beatStrip.className = "mp-beat-strip";
  beatStrip.setAttribute("aria-hidden", "true");
  const beatDots: HTMLSpanElement[] = [];
  for (let i = 0; i < beatsPerBar; i++) {
    const dot = document.createElement("span");
    dot.className = i === 0 ? "mp-beat-dot mp-beat-accent" : "mp-beat-dot";
    beatStrip.append(dot);
    beatDots.push(dot);
  }

  const toggles = document.createElement("div");
  toggles.className = "mp-deck-toggles";
  const clickToggle = document.createElement("button");
  clickToggle.type = "button";
  clickToggle.className = "mp-track-toggle";
  const syncClickLabel = () => {
    clickToggle.textContent = clickEnabled ? "Click: On" : "Click: Off";
    clickToggle.setAttribute("aria-pressed", String(clickEnabled));
  };

  const trackToggle = document.createElement("button");
  trackToggle.type = "button";
  trackToggle.className = "mp-track-toggle";
  const syncToggleLabel = () => {
    trackToggle.textContent = showTrack ? "Notes track: On" : "Notes track: Off";
    trackToggle.setAttribute("aria-pressed", String(showTrack));
  };
  toggles.append(clickToggle, trackToggle);
  bar.append(legend, beatStrip, toggles);

  const canvasWrap = document.createElement("div");
  canvasWrap.className = "mp-deck-canvas-wrap";
  const canvas = document.createElement("canvas");
  canvas.className = "mp-deck-canvas";
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", `Example and You keyboards (${noteName(layout.from)}–${noteName(layout.to)})`);
  canvasWrap.append(canvas);
  root.append(bar, canvasWrap);

  // ── Isotropic layout metrics (never stretches keys or circles!) ────────
  const sectionOffsets = () => {
    const exLabelY = 0;
    const exTrackY = LANE_LABEL_H;
    const exKbY = exTrackY + (showTrack ? EXAMPLE_TRACK_H : 0);
    const youLabelY = exKbY + EXAMPLE_KB_H + LANE_GAP;
    const youTrackY = youLabelY + LANE_LABEL_H;
    const youKbY = youTrackY + (showTrack ? YOU_TRACK_H : 0);
    return { exLabelY, exTrackY, exKbY, youLabelY, youTrackY, youKbY, totalH: youKbY + YOU_KB_H };
  };

  /** Compute uniform scale & centered horizontal offset so 1 logical X unit == 1 logical Y unit. */
  const computeViewport = () => {
    const availW = Math.max(1, canvasWrap.clientWidth || layout.totalW);
    const scale = Math.min(MAX_DECK_SCALE, availW / layout.totalW);
    const logicalH = sectionOffsets().totalH;
    const cssW = Math.round(layout.totalW * scale);
    const cssH = Math.round(logicalH * scale);
    return { scale, logicalH, cssW, cssH };
  };

  // ── Simulation & animation state ───────────────────────────────────────
  const heldYou = new Map<number, number>();
  const springYou = new Map<number, number>();
  const springEx = new Map<number, number>();
  const flashesYou = new Map<number, KeyFlash>();
  let ghosts: GhostMarker[] = [];
  let ripples: HitRipple[] = [];
  let sparks: Spark[] = [];
  let streak = 0;
  let flow = 0;
  let shakeX = 0;
  let shakeVx = 0;
  let shakeY = 0;
  let shakeVy = 0;
  let lastFrameMs = 0;
  let rafId = 0;
  let screenNote: number | null = null;

  let run: {
    zeroAtMs: number;
    mode: "demo" | "exercise";
    endBeat: number;
    matchedTargets: Set<number>;
    openGhosts: Map<number, GhostMarker>;
    lastBeatIndex: number;
    pausedBeat: number | null;
    resumeAtMs: number | null;
    countInStartMs: number | null;
  } | null = null;

  const restingFingers = (): Map<number, OptionalFingering> => {
    const m = new Map<number, OptionalFingering>();
    for (const e of events) {
      if (!m.has(e.note)) {
        m.set(e.note, {
          ...(e.hand ? { hand: e.hand } : {}),
          ...(showFingering && e.finger ? { finger: e.finger } : {}),
        });
      }
    }
    return m;
  };

  const setBeatDot = (beatIdx: number | null) => {
    const active = beatIdx === null ? -1 : ((beatIdx % beatsPerBar) + beatsPerBar) % beatsPerBar;
    beatDots.forEach((dot, i) => dot.classList.toggle("mp-beat-now", i === active));
  };

  const wake = () => {
    if (rafId || signal.aborted) return;
    lastFrameMs = performance.now();
    rafId = requestAnimationFrame(loop);
  };

  const kickShake = (kind: "wrong" | "thump") => {
    if (reducedMotion) return;
    if (kind === "wrong") shakeVx += (Math.random() < 0.5 ? -1 : 1) * 145;
    else shakeVy += 95;
    wake();
  };

  const spawnSparks = (cx: number, hitY: number, quality: HitQuality, velocity: number) => {
    if (reducedMotion || quality === "wrong") return;
    const count = quality === "perfect" ? 9 : 4;
    const velScale = 0.65 + 0.55 * (velocity / 127);
    const color = QUALITY_PALETTE[quality].spark;
    for (let i = 0; i < count; i++) {
      const angle = -Math.PI * (0.15 + Math.random() * 0.7);
      const speed = (28 + Math.random() * (quality === "perfect" ? 72 : 42)) * velScale;
      sparks.push({
        x: cx + (Math.random() - 0.5) * 8,
        y: hitY,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life: 0,
        maxLife: 0.24 + Math.random() * 0.22,
        size: quality === "perfect" ? 1.8 + Math.random() * 1.4 : 1.3 + Math.random() * 1.0,
        color,
      });
    }
  };

  const samePitch = (a: number, b: number) => (ignoreOctave ? a % 12 === b % 12 : a === b);

  // ── Live MIDI input handler ────────────────────────────────────────────
  const handleMidi = hub.onMessage((event: MidiEvent) => {
    if (event.type !== "noteon" && event.type !== "noteoff") return;
    const nowMs = performance.now();

    if (event.type === "noteon") heldYou.set(event.note, event.velocity);
    else heldYou.delete(event.note);

    const gradingActive = Boolean(
      run
      && run.mode === "exercise"
      && (run.pausedBeat === null || (run.resumeAtMs !== null && event.time >= run.resumeAtMs - 150)),
    );
    if (run && gradingActive) {
      const beatMs = 60_000 / bpm;
      const nowBeat = (event.time - run.zeroAtMs) / beatMs;

      if (event.type === "noteoff") {
        const open = run.openGhosts.get(event.note);
        if (open) {
          open.endBeat = Math.max(open.hitBeat + 0.12, nowBeat);
          run.openGhosts.delete(event.note);
        }
      } else if (nowBeat >= -toleranceBeats) {
        let bestIdx: number | null = null;
        let bestDiffBeats = Infinity;
        for (let i = 0; i < events.length; i++) {
          if (run.matchedTargets.has(i)) continue;
          const t = events[i]!;
          if (!samePitch(event.note, t.note)) continue;
          const diff = nowBeat - t.beat;
          if (Math.abs(diff) <= toleranceBeats && Math.abs(diff) < Math.abs(bestDiffBeats)) {
            bestIdx = i;
            bestDiffBeats = diff;
          }
        }

        let quality: HitQuality;
        let offsetMs: number | null = null;
        if (bestIdx !== null) {
          run.matchedTargets.add(bestIdx);
          offsetMs = Math.round(bestDiffBeats * beatMs);
          quality = Math.abs(offsetMs) <= PERFECT_HIT_MS ? "perfect" : "good";
          streak += 1;
          const matchedTarget = events[bestIdx]!;
          const simultaneous = events.filter((e) => Math.abs(e.beat - matchedTarget.beat) < 0.05).length;
          if (quality === "perfect" && (simultaneous >= 2 || (Math.abs(matchedTarget.beat % beatsPerBar) < 0.05 && event.velocity >= 85))) {
            kickShake("thump");
          }
        } else {
          quality = "wrong";
          streak = 0;
          kickShake("wrong");
        }

        flashesYou.set(event.note, {
          quality,
          at: nowMs,
          duration: quality === "perfect" ? 340 : quality === "good" ? 260 : 240,
          velocity: event.velocity,
        });

        const geom = layout.byNote.get(event.note);
        if (geom) {
          ripples.push({ cx: geom.cx, quality, at: nowMs, velocity: event.velocity });
          if (showTrack) {
            const { youTrackY } = sectionOffsets();
            const hitY = youTrackY + YOU_TRACK_H - 1.5;
            spawnSparks(geom.cx, hitY, quality, event.velocity);
          }
        }

        const ghost: GhostMarker = {
          note: event.note,
          hitBeat: nowBeat,
          endBeat: null,
          quality,
          offsetBeats: bestIdx !== null ? bestDiffBeats : null,
          velocity: event.velocity,
          targetIndex: bestIdx,
        };
        ghosts.push(ghost);
        run.openGhosts.set(event.note, ghost);

        initial.onLiveHit?.({
          note: event.note,
          quality,
          offsetMs,
          velocity: event.velocity,
          matchedIndex: bestIdx,
        });
      }
    }
    wake();
  });

  // ── Pointer hit-testing on the You keybed (uses isotropic canvas rect) ─
  const hitTestYouKey = (clientX: number, clientY: number): number | null => {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const { logicalH } = computeViewport();
    const lx = ((clientX - rect.left) / rect.width) * layout.totalW;
    const ly = ((clientY - rect.top) / rect.height) * logicalH;
    const { youKbY } = sectionOffsets();
    const kbScaleY = YOU_KB_H / KEY_WHITE_H;
    const ky = (ly - youKbY) / kbScaleY;
    if (ky < 0 || ky > KEY_WHITE_H) return null;
    for (const g of layout.keys) {
      if (g.black && lx >= g.x && lx <= g.x + g.w && ky <= g.h) return g.note;
    }
    for (const g of layout.keys) {
      if (!g.black && lx >= g.x && lx <= g.x + g.w && ky <= g.h) return g.note;
    }
    return null;
  };

  const releaseScreenNote = () => {
    if (screenNote === null) return;
    const note = screenNote;
    screenNote = null;
    heldYou.delete(note);
    try { hub.send([0x80 | ((initial.channel ?? hub.getSettings().outputChannel) - 1), note, 0]); } catch { /* no output */ }
    wake();
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (initial.playable === false) return;
    const note = hitTestYouKey(e.clientX, e.clientY);
    if (note === null) return;
    releaseScreenNote();
    screenNote = note;
    heldYou.set(note, 100);
    try { hub.send([0x90 | ((initial.channel ?? hub.getSettings().outputChannel) - 1), note, 100]); } catch { /* no output */ }
    wake();
  });
  window.addEventListener("pointerup", releaseScreenNote);

  const applyClickEnabled = (next: boolean, notify: boolean) => {
    clickEnabled = next;
    syncClickLabel();
    try { window.localStorage.setItem(CLICK_STORAGE_KEY, clickEnabled ? "on" : "off"); } catch { /* ignore */ }
    if (clickEnabled) clickAudio.unlock();
    if (notify) initial.onClickTrackChange?.(clickEnabled);
  };
  clickToggle.addEventListener("click", () => {
    applyClickEnabled(!clickEnabled, true);
  });

  trackToggle.addEventListener("click", () => {
    showTrack = !showTrack;
    syncToggleLabel();
    drawFrame(performance.now(), 0);
  });

  // ── Drawing helpers (solid colors, sharp corners, matched hand palette) ─
  const drawLaneHeader = (ctx: CanvasRenderingContext2D, y: number, title: string, rightNote?: string) => {
    ctx.save();
    ctx.fillStyle = "#121722";
    ctx.fillRect(0, y, layout.totalW, LANE_LABEL_H);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.16)";
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(0, y + LANE_LABEL_H);
    ctx.lineTo(layout.totalW, y + LANE_LABEL_H);
    ctx.stroke();

    ctx.fillStyle = "#cbd5e1";
    ctx.font = "600 9.5px ui-sans-serif, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(title, 8, y + LANE_LABEL_H / 2 + 0.5);

    if (rightNote) {
      ctx.fillStyle = "#7c8aa0";
      ctx.font = "500 8.5px ui-sans-serif, system-ui, sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(rightNote, layout.totalW - 8, y + LANE_LABEL_H / 2 + 0.5);
    }
    ctx.restore();
  };

  const drawFallingTrack = (
    ctx: CanvasRenderingContext2D,
    topY: number,
    trackH: number,
    currentBeat: number,
    isYou: boolean,
    nowMs: number,
  ) => {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, topY, layout.totalW, trackH);
    ctx.clip();

    // Solid dark backdrop (no gradients).
    ctx.fillStyle = "#0d1117";
    ctx.fillRect(0, topY, layout.totalW, trackH);

    // Subtle solid black-key lane columns.
    ctx.fillStyle = "#080b10";
    for (const g of layout.keys) {
      if (g.black) ctx.fillRect(g.x, topY, g.w, trackH);
    }

    // Both Example and You place the hit line right at the top edge of the keybed.
    const hitY = topY + trackH - 1.5;
    const pxPerBeat = (hitY - topY) / lookaheadBeats;
    const beatToY = (b: number) => hitY - (b - currentBeat) * pxPerBeat;

    // Octave column guides.
    ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
    ctx.lineWidth = 0.8;
    for (const ox of layout.octaves) {
      ctx.beginPath();
      ctx.moveTo(ox, topY);
      ctx.lineTo(ox, topY + trackH);
      ctx.stroke();
    }

    // Scrolling beat & measure gridlines.
    const minBeat = Math.floor(currentBeat - 1);
    const maxBeat = Math.ceil(currentBeat + lookaheadBeats + 1);
    for (let b = minBeat; b <= maxBeat; b++) {
      const y = beatToY(b);
      if (y < topY - 2 || y > topY + trackH + 2) continue;
      const isBar = ((b % beatsPerBar) + beatsPerBar) % beatsPerBar === 0;
      ctx.strokeStyle = isBar ? "rgba(148, 163, 184, 0.24)" : "rgba(148, 163, 184, 0.08)";
      ctx.lineWidth = isBar ? 1.1 : 0.7;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(layout.totalW, y);
      ctx.stroke();
    }

    // Hit-line seam + solid subtle flow glow on You track.
    if (isYou) {
      ctx.save();
      if (flow > 0.02) {
        ctx.shadowColor = "rgba(52, 211, 153, 0.9)";
        ctx.shadowBlur = 4 + flow * 12;
      }
      ctx.strokeStyle = `rgba(52, 211, 153, ${(0.28 + flow * 0.68).toFixed(2)})`;
      ctx.lineWidth = 1.5 + flow * 1.1;
      ctx.beginPath();
      ctx.moveTo(0, hitY);
      ctx.lineTo(layout.totalW, hitY);
      ctx.stroke();
      ctx.restore();
    }

    // Falling target bars: sharp rectangular corners, solid hand colors, matched dark ink digits.
    const drawBars = (blackPass: boolean) => {
      for (let i = 0; i < events.length; i++) {
        const e = events[i]!;
        const geom = layout.byNote.get(e.note);
        if (!geom || geom.black !== blackPass) continue;
        const yBottom = beatToY(e.beat);
        const yTop = beatToY(e.beat + Math.max(0.18, e.duration));
        if (yBottom < topY - 8 || yTop > topY + trackH + 8) continue;

        const bw = NOTE_BAR_W;
        const bx = geom.cx - bw / 2;
        const bh = Math.max(12, yBottom - yTop);
        const by = yBottom - bh;
        const activeNow = currentBeat >= e.beat && currentBeat <= e.beat + e.duration;
        const matched = isYou && Boolean(run?.matchedTargets.has(i));
        const pal = HAND_PALETTE[e.hand ?? "R"];

        ctx.save();
        if (isYou && matched) {
          ctx.fillStyle = "rgba(52, 211, 153, 0.28)";
          ctx.strokeStyle = "#34d399";
        } else if (isYou) {
          ctx.fillStyle = pal.youTrack;
          ctx.strokeStyle = pal.stroke;
        } else {
          ctx.fillStyle = activeNow ? pal.solidActive : pal.solid;
          ctx.strokeStyle = activeNow ? "#ffffff" : pal.stroke;
          if (activeNow) {
            ctx.shadowColor = pal.glow;
            ctx.shadowBlur = 8;
          }
        }
        ctx.fillRect(bx, by, bw, bh);
        ctx.lineWidth = activeNow && !isYou ? 1.2 : 0.9;
        ctx.strokeRect(bx, by, bw, bh);
        ctx.shadowBlur = 0;

        // Crisp finger digit anchored near bottom of bar (omitted when fingering is opted out).
        if (showFingering && e.finger !== undefined && bh >= 13) {
          ctx.fillStyle = pal.ink;
          ctx.font = "700 9.5px ui-sans-serif, system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(String(e.finger), geom.cx, Math.min(yBottom - 6.5, by + bh - 6.5));
        }
        ctx.restore();
      }
    };
    drawBars(false);
    drawBars(true);

    // Ghosted hit markers on You track: sharp corners, exact pitch & early/late onset.
    if (isYou && ghosts.length > 0) {
      for (const g of ghosts) {
        const geom = layout.byNote.get(g.note);
        if (!geom) continue;
        const endB = g.endBeat ?? Math.max(g.hitBeat + 0.16, currentBeat);
        const yBottom = beatToY(g.hitBeat);
        const yTop = beatToY(endB);
        if (yBottom < topY - 10 || yTop > topY + trackH + 14) continue;

        const gw = GHOST_BAR_W;
        const gx = geom.cx - gw / 2;
        const gh = Math.max(7, yBottom - yTop);
        const gy = yBottom - gh;
        const q = QUALITY_PALETTE[g.quality];

        ctx.save();
        ctx.fillStyle = q.fill;
        ctx.strokeStyle = q.stroke;
        ctx.lineWidth = 1.3;
        ctx.setLineDash([3, 2]);
        ctx.fillRect(gx, gy, gw, gh);
        ctx.strokeRect(gx, gy, gw, gh);
        ctx.setLineDash([]);

        // Sharp onset tick showing exact strike time vs target bar.
        ctx.strokeStyle = q.stroke;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(gx, yBottom);
        ctx.lineTo(gx + gw, yBottom);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Additive hit-line ripples + soft square sparks on You track.
    if (isYou) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      for (const r of ripples) {
        const t = (nowMs - r.at) / 310;
        if (t < 0 || t >= 1) continue;
        const ease = 1 - (1 - t) * (1 - t);
        const alpha = (1 - t) * (0.45 + 0.5 * (r.velocity / 127));
        const rx = 5 + ease * (r.quality === "perfect" ? 26 : 16);
        const ry = rx * 0.34;
        const q = QUALITY_PALETTE[r.quality];
        ctx.globalAlpha = Math.max(0, alpha);
        ctx.strokeStyle = q.stroke;
        ctx.lineWidth = r.quality === "perfect" ? 2.2 : 1.5;
        ctx.beginPath();
        ctx.ellipse(r.cx, hitY, rx, ry, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      for (const s of sparks) {
        const alpha = Math.max(0, 1 - s.life / s.maxLife);
        const sz = s.size * (0.6 + 0.4 * alpha);
        ctx.globalAlpha = alpha * 0.9;
        ctx.fillStyle = s.color;
        ctx.fillRect(s.x - sz / 2, s.y - sz / 2, sz, sz);
      }
      ctx.restore();
    }

    ctx.restore();
  };

  const drawKeybed = (
    ctx: CanvasRenderingContext2D,
    topY: number,
    kbH: number,
    isYou: boolean,
    activeEx: Map<number, TrackEvent>,
    upcomingEx: Map<number, OptionalFingering>,
    restMap: Map<number, OptionalFingering>,
    nowMs: number,
  ) => {
    const scaleY = kbH / KEY_WHITE_H;
    const springs = isYou ? springYou : springEx;

    const drawKey = (g: KeyGeom) => {
      const press = springs.get(g.note) ?? 0;
      const exEv = !isYou ? activeEx.get(g.note) : undefined;
      const flash = isYou ? flashesYou.get(g.note) : undefined;
      let flashAlpha = 0;
      if (flash) {
        const t = (nowMs - flash.at) / flash.duration;
        flashAlpha = t >= 1 ? 0 : (1 - t) * (1 - t);
      }
      const fingerInfo: OptionalFingering | undefined = !isYou
        ? (exEv
          ? { ...(exEv.hand ? { hand: exEv.hand } : {}), ...(showFingering && exEv.finger ? { finger: exEv.finger } : {}) }
          : upcomingEx.get(g.note) ?? restMap.get(g.note))
        : undefined;
      const isActive = isYou ? heldYou.has(g.note) : Boolean(exEv);
      const isTarget = !isYou && Boolean(upcomingEx.get(g.note) ?? restMap.get(g.note));

      const kh = g.h * scaleY;
      const depY = press * (g.black ? 2 : 3);
      const x = g.x + (g.black ? 0.5 : 0.4);
      const w = g.w - (g.black ? 1 : 0.8);
      const y = topY + depY * 0.35;
      const h = kh - (g.black ? 0 : 1) - depY * 0.1;

      ctx.save();

      // Solid flat key colors (no gradients).
      let fill: string;
      if (flash && flashAlpha > 0.08) {
        fill = QUALITY_PALETTE[flash.quality].key;
      } else if (isActive) {
        const pal = HAND_PALETTE[exEv?.hand ?? "R"];
        fill = g.black ? pal.keyBlack : pal.keyWhite;
      } else if (isTarget && fingerInfo) {
        const pal = HAND_PALETTE[fingerInfo.hand ?? "R"];
        fill = g.black ? pal.targetBlack : pal.targetWhite;
      } else {
        fill = g.black ? "#18181b" : "#f8fafc";
      }

      ctx.fillStyle = fill;
      ctx.fillRect(x, y, w, h);

      // Subtle solid pressed top inset bar for tactile depth without gradients.
      if (press > 0.06) {
        ctx.fillStyle = `rgba(9, 13, 22, ${(0.12 + press * 0.18).toFixed(2)})`;
        ctx.fillRect(x, y, w, 2.5 + press * 2.5);
      }

      ctx.strokeStyle = g.black ? "rgba(148, 163, 184, 0.24)" : "rgba(15, 23, 42, 0.35)";
      ctx.lineWidth = 0.85;
      ctx.strokeRect(x, y, w, h);

      // Additive bloom halo on active / timing-flashed keys.
      if (flash && flashAlpha > 0.04) {
        const q = QUALITY_PALETTE[flash.quality];
        const velBoost = 0.55 + 0.45 * (flash.velocity / 127);
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = flashAlpha * (flash.quality === "perfect" ? 0.85 : 0.6) * velBoost;
        ctx.shadowColor = q.glow;
        ctx.shadowBlur = (flash.quality === "perfect" ? 16 : 9) * velBoost;
        ctx.fillStyle = q.key;
        ctx.fillRect(x + 0.5, y, w - 1, h);
        ctx.restore();
      } else if (isActive && press > 0.1) {
        const pal = HAND_PALETTE[exEv?.hand ?? "R"];
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = 0.14 + press * 0.2;
        ctx.shadowColor = pal.glow;
        ctx.shadowBlur = 6 + press * 8;
        ctx.fillStyle = pal.solid;
        ctx.fillRect(x + 1, y, w - 2, h);
        ctx.restore();
      }

      // Octave C labels on white keys.
      if (!g.black && g.note % 12 === 0) {
        ctx.fillStyle = isActive ? "#090d16" : "#64748b";
        ctx.font = "600 8px ui-sans-serif, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillText(noteName(g.note), g.cx, y + h - 3.5);
      }

      // Finger circle on keys: uniform size and solid hand color scheme across white & black keys (omitted when opted out).
      if (showFingering && fingerInfo && fingerInfo.finger !== undefined) {
        const pal = HAND_PALETTE[fingerInfo.hand ?? "R"];
        const r = FINGER_BADGE_R;
        const cy = g.black ? y + h - 11.5 : y + h - 19;
        ctx.beginPath();
        ctx.arc(g.cx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = isActive ? pal.solidActive : pal.solid;
        ctx.fill();
        ctx.strokeStyle = pal.ink;
        ctx.lineWidth = isActive ? 1.25 : 0.75;
        ctx.stroke();

        ctx.fillStyle = pal.ink;
        ctx.font = "700 9.5px ui-sans-serif, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(fingerInfo.finger), g.cx, cy + 0.4);
      }

      ctx.restore();
    };

    for (const g of layout.keys) if (!g.black) drawKey(g);
    for (const g of layout.keys) if (g.black) drawKey(g);
  };

  // ── Main simulation & render frame ─────────────────────────────────────
  const drawFrame = (nowMs: number, dtSec: number): boolean => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const vp = computeViewport();
    const targetW = Math.max(1, Math.round(vp.cssW * dpr));
    const targetH = Math.max(1, Math.round(vp.cssH * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH || canvas.style.width !== `${vp.cssW}px` || canvas.style.height !== `${vp.cssH}px`) {
      canvas.width = targetW;
      canvas.height = targetH;
      canvas.style.width = `${vp.cssW}px`;
      canvas.style.height = `${vp.cssH}px`;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;

    const beatMs = 60_000 / bpm;
    let currentBeat = -0.35;
    let animatingRun = false;

    if (run) {
      if (run.pausedBeat !== null) {
        if (run.resumeAtMs !== null && nowMs >= run.resumeAtMs) {
          run.pausedBeat = null;
          run.resumeAtMs = null;
          run.countInStartMs = null;
          run.lastBeatIndex = Number.NaN;
          currentBeat = (nowMs - run.zeroAtMs) / beatMs;
          animatingRun = true;
        } else {
          currentBeat = run.pausedBeat;
          if (run.countInStartMs !== null && run.resumeAtMs !== null) {
            animatingRun = true;
            if (nowMs >= run.countInStartMs) {
              const beatIdx = Math.floor((nowMs - run.countInStartMs) / beatMs);
              if (beatIdx !== run.lastBeatIndex) {
                run.lastBeatIndex = beatIdx;
                setBeatDot(beatIdx);
              }
            }
          }
        }
      } else {
        currentBeat = (nowMs - run.zeroAtMs) / beatMs;
        animatingRun = true;
      }

      if (run.pausedBeat === null) {
        const beatIdx = Math.floor(currentBeat);
        if (beatIdx !== run.lastBeatIndex) {
          run.lastBeatIndex = beatIdx;
          setBeatDot(beatIdx);
        }
        if (run.mode === "exercise" && streak > 0) {
          for (let i = 0; i < events.length; i++) {
            if (!run.matchedTargets.has(i) && currentBeat > events[i]!.beat + toleranceBeats + 0.05) {
              streak = 0;
              break;
            }
          }
        }
        if (currentBeat > run.endBeat + 0.5) {
          run = null;
          animatingRun = false;
          setBeatDot(null);
        }
      }
    }

    const activeEx = new Map<number, TrackEvent>();
    const upcomingEx = new Map<number, OptionalFingering>();
    const restMap = restingFingers();
    if (run) {
      for (const e of events) {
        if (currentBeat >= e.beat && currentBeat < e.beat + Math.max(0.08, e.duration)) {
          activeEx.set(e.note, e);
        } else if (e.beat >= currentBeat - 0.05 && e.beat <= currentBeat + 1.05 && !upcomingEx.has(e.note)) {
          upcomingEx.set(e.note, {
            ...(e.hand ? { hand: e.hand } : {}),
            ...(showFingering && e.finger ? { finger: e.finger } : {}),
          });
        }
      }
    }

    let needsMoreFrames = animatingRun;
    const stepSprings = (
      springs: Map<number, number>,
      targetOf: (note: number) => number,
    ) => {
      const k = dtSec > 0 ? 1 - Math.exp(-24 * dtSec) : 1;
      for (const g of layout.keys) {
        const target = targetOf(g.note);
        const prev = springs.get(g.note) ?? 0;
        const next = prev + (target - prev) * k;
        if (Math.abs(next - target) > 0.004) {
          springs.set(g.note, next);
          needsMoreFrames = true;
        } else if (target === 0) {
          springs.delete(g.note);
        } else {
          springs.set(g.note, target);
        }
      }
    };
    stepSprings(springEx, (n) => {
      const ev = activeEx.get(n);
      return ev ? 0.45 + 0.55 * ((ev.velocity ?? 96) / 127) : 0;
    });
    stepSprings(springYou, (n) => {
      const vel = heldYou.get(n);
      return vel !== undefined ? 0.35 + 0.65 * (vel / 127) : 0;
    });

    const targetFlow = run?.mode === "exercise" ? Math.min(1, streak / 6) : 0;
    const flowStep = dtSec > 0 ? 1 - Math.exp(-8 * dtSec) : 1;
    flow += (targetFlow - flow) * flowStep;
    if (Math.abs(targetFlow - flow) > 0.005) needsMoreFrames = true;
    else flow = targetFlow;

    if (dtSec > 0 && (Math.abs(shakeX) > 0.03 || Math.abs(shakeVx) > 0.5 || Math.abs(shakeY) > 0.03 || Math.abs(shakeVy) > 0.5)) {
      const stiffness = 900;
      const damping = 32;
      const ax = -stiffness * shakeX - damping * shakeVx;
      const ay = -stiffness * shakeY - damping * shakeVy;
      shakeVx += ax * dtSec;
      shakeX += shakeVx * dtSec;
      shakeVy += ay * dtSec;
      shakeY += shakeVy * dtSec;
      needsMoreFrames = true;
    } else if (dtSec > 0) {
      shakeX = 0; shakeVx = 0; shakeY = 0; shakeVy = 0;
    }

    for (const [note, f] of flashesYou) {
      if (nowMs - f.at >= f.duration) flashesYou.delete(note);
      else needsMoreFrames = true;
    }
    ripples = ripples.filter((r) => nowMs - r.at < 310);
    if (ripples.length > 0) needsMoreFrames = true;

    if (sparks.length > 0) {
      const nextSparks: Spark[] = [];
      for (const s of sparks) {
        s.life += dtSec;
        if (s.life < s.maxLife) {
          s.x += s.vx * dtSec;
          s.y += s.vy * dtSec;
          s.vy += 120 * dtSec;
          nextSparks.push(s);
        }
      }
      sparks = nextSparks;
      if (sparks.length > 0) needsMoreFrames = true;
    }

    // ── Paint unified canvas with UNIFORM isotropic scale (no stretching!) ──
    const off = sectionOffsets();
    ctx.save();
    ctx.scale(vp.scale * dpr, vp.scale * dpr);
    ctx.fillStyle = "#0d1117";
    ctx.fillRect(0, 0, layout.totalW, vp.logicalH);
    ctx.translate(shakeX, shakeY);

    drawLaneHeader(ctx, off.exLabelY, "EXAMPLE", run ? `${bpm} BPM` : "Expected notes & fingering");
    if (showTrack) drawFallingTrack(ctx, off.exTrackY, EXAMPLE_TRACK_H, currentBeat, false, nowMs);
    drawKeybed(ctx, off.exKbY, EXAMPLE_KB_H, false, activeEx, upcomingEx, restMap, nowMs);

    ctx.fillStyle = "#0d1117";
    ctx.fillRect(-4, off.exKbY + EXAMPLE_KB_H, layout.totalW + 8, LANE_GAP);

    drawLaneHeader(ctx, off.youLabelY, "YOU", run?.mode === "exercise" ? "Live input · ghost markers" : "Live MIDI input");
    if (showTrack) drawFallingTrack(ctx, off.youTrackY, YOU_TRACK_H, currentBeat, true, nowMs);
    drawKeybed(ctx, off.youKbY, YOU_KB_H, true, activeEx, upcomingEx, restMap, nowMs);

    ctx.restore();
    return needsMoreFrames;
  };

  const loop = (nowMs: number) => {
    rafId = 0;
    const dtSec = Math.min(0.05, Math.max(0, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    const active = drawFrame(nowMs, dtSec);
    if (active && !signal.aborted) {
      rafId = requestAnimationFrame(loop);
    }
  };

  const stopPlay = () => {
    run = null;
    setBeatDot(null);
    wake();
  };

  const reset = () => {
    run = null;
    ghosts = [];
    ripples = [];
    sparks = [];
    flashesYou.clear();
    streak = 0;
    flow = 0;
    shakeX = 0; shakeVx = 0; shakeY = 0; shakeVy = 0;
    setBeatDot(null);
    drawFrame(performance.now(), 0);
  };

  syncClickLabel();
  syncToggleLabel();
  drawFrame(performance.now(), 0);

  const onResize = () => { drawFrame(performance.now(), 0); };
  window.addEventListener("resize", onResize);
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
  ro?.observe(canvasWrap);

  const dispose = () => {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    handleMidi();
    releaseScreenNote();
    window.removeEventListener("resize", onResize);
    ro?.disconnect();
    root.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });

  return {
    startPlay({ zeroAtMs, mode, endBeat }) {
      ghosts = [];
      ripples = [];
      sparks = [];
      flashesYou.clear();
      streak = 0;
      flow = 0;
      const last = endBeat ?? Math.max(0, ...events.map((e) => e.beat + e.duration)) + 1;
      run = {
        zeroAtMs,
        mode,
        endBeat: last,
        matchedTargets: new Set(),
        openGhosts: new Map(),
        lastBeatIndex: Number.NaN,
        pausedBeat: null,
        resumeAtMs: null,
        countInStartMs: null,
      };
      wake();
    },
    pause() {
      if (!run) return null;
      if (run.pausedBeat !== null) {
        run.resumeAtMs = null;
        run.countInStartMs = null;
        setBeatDot(null);
        drawFrame(performance.now(), 0);
        return run.pausedBeat;
      }
      const now = performance.now();
      const b = (now - run.zeroAtMs) / (60_000 / bpm);
      run.pausedBeat = b;
      run.resumeAtMs = null;
      run.countInStartMs = null;
      run.lastBeatIndex = Number.NaN;
      for (const g of run.openGhosts.values()) g.endBeat = Math.max(g.hitBeat + 0.12, b);
      run.openGhosts.clear();
      setBeatDot(null);
      drawFrame(now, 0);
      return b;
    },
    resume({ zeroAtMs, countInStartMs, resumeAtMs }) {
      if (!run) return;
      run.zeroAtMs = zeroAtMs;
      const now = performance.now();
      if (resumeAtMs !== undefined && resumeAtMs > now) {
        run.resumeAtMs = resumeAtMs;
        run.countInStartMs = countInStartMs ?? now;
      } else {
        run.pausedBeat = null;
        run.resumeAtMs = null;
        run.countInStartMs = null;
      }
      run.lastBeatIndex = Number.NaN;
      wake();
    },
    isPaused() {
      return Boolean(run && run.pausedBeat !== null && run.resumeAtMs === null);
    },
    stopPlay,
    reset,
    setShowTrack(show) {
      showTrack = show;
      syncToggleLabel();
      drawFrame(performance.now(), 0);
    },
    isClickEnabled() {
      return clickEnabled;
    },
    setClickEnabled(enabled) {
      applyClickEnabled(enabled, true);
    },
    updateEvents(next, nextBpm) {
      events = next.slice();
      if (nextBpm) bpm = nextBpm;
      syncLegend();
      drawFrame(performance.now(), 0);
    },
    dispose,
  };
}

// ── Visual End-of-Take Summary Bar ─────────────────────────────────────────

export interface AttemptSummaryData {
  attemptNumber?: number;
  score: number;
  counts: { target: number; correct: number; wrong: number; missed: number; extra: number };
  timing?: { meanMs: number; meanAbsMs: number; stdevMs: number; tendency: string } | null;
  target: Array<{ note: number; beat: number; hand?: Hand; finger?: Finger }>;
  matches?: Array<{ note: number; beat: number; offsetMs: number }>;
  wrong?: Array<{ expected: number; played: number; beat: number; offsetMs: number }>;
  missed?: Array<{ note: number; beat: number }>;
}

/** Clean visual end-of-take summary: horizontal score bar + note-by-note color strip. */
export function mountAttemptSummary(container: HTMLElement, data: AttemptSummaryData): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "mp-attempt-summary";

  const pct = Math.round(Math.max(0, Math.min(1, data.score)) * 100);
  const tier = pct >= 85 ? "high" : pct >= 60 ? "mid" : "low";

  const top = document.createElement("div");
  top.className = "mp-summary-top";
  const label = document.createElement("span");
  label.className = "mp-summary-score";
  label.textContent = `${data.attemptNumber ? `Attempt ${data.attemptNumber} · ` : ""}${pct}%`;
  const detail = document.createElement("span");
  detail.className = "mp-summary-meta";
  const parts = [
    `${data.counts.correct}/${data.counts.target} correct`,
    data.counts.wrong ? `${data.counts.wrong} wrong` : null,
    data.counts.missed ? `${data.counts.missed} missed` : null,
    data.counts.extra ? `${data.counts.extra} extra` : null,
    data.timing ? `${data.timing.meanMs > 0 ? "+" : ""}${data.timing.meanMs}ms (${data.timing.tendency})` : null,
  ].filter(Boolean);
  detail.textContent = parts.join(" · ");
  top.append(label, detail);

  const barBg = document.createElement("div");
  barBg.className = "mp-score-bar";
  const barFill = document.createElement("div");
  barFill.className = `mp-score-fill mp-score-${tier}`;
  barFill.style.width = `${pct}%`;
  barBg.append(barFill);

  const strip = document.createElement("div");
  strip.className = "mp-note-strip";
  const matchQueue = (data.matches ?? []).slice();
  const wrongQueue = (data.wrong ?? []).slice();

  for (const t of data.target) {
    const pip = document.createElement("span");
    const mIdx = matchQueue.findIndex((m) => m.note === t.note && Math.abs(m.beat - t.beat) < 0.001);
    const wIdx = mIdx < 0 ? wrongQueue.findIndex((w) => w.expected === t.note && Math.abs(w.beat - t.beat) < 0.001) : -1;
    const fingerStr = t.hand && t.finger ? ` ${formatFingering({ hand: t.hand, finger: t.finger })}` : "";
    if (mIdx >= 0) {
      const m = matchQueue.splice(mIdx, 1)[0]!;
      const perfect = Math.abs(m.offsetMs) <= PERFECT_HIT_MS;
      pip.className = `mp-pip ${perfect ? "mp-pip-perfect" : "mp-pip-good"}`;
      pip.title = `${noteName(t.note)}${fingerStr} · ${m.offsetMs > 0 ? "+" : ""}${m.offsetMs}ms`;
    } else if (wIdx >= 0) {
      const w = wrongQueue.splice(wIdx, 1)[0]!;
      pip.className = "mp-pip mp-pip-wrong";
      pip.title = `${noteName(t.note)}${fingerStr} · played ${noteName(w.played)}`;
    } else {
      pip.className = "mp-pip mp-pip-missed";
      pip.title = `${noteName(t.note)}${fingerStr} · missed`;
    }
    strip.append(pip);
  }

  wrap.append(top, barBg, strip);
  container.append(wrap);
  return wrap;
}

/** Held notes, sustain, last CC and pitch bend from the input. */
export function mountLiveNotes(container: HTMLElement, hub: MidiHub, signal: AbortSignal): { dispose(): void } {
  const root = document.createElement("div");
  root.className = "mp-live";
  container.append(root);
  const held = new Map<number, number>();
  let sustain = false;
  let lastCc: string | null = null;
  let bend = 0;
  const paint = () => {
    const notes = [...held.keys()].sort((a, b) => a - b);
    root.textContent = "";
    const line = (label: string, value: string) => {
      const row = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = `${label}: `;
      row.append(strong, document.createTextNode(value));
      root.append(row);
    };
    line("Notes", notes.length ? notes.map((n) => `${noteName(n)} (${held.get(n)})`).join("  ") : "—");
    line("Sustain", sustain ? "down" : "up");
    line("Last CC", lastCc ?? "—");
    line("Pitch bend", String(bend));
  };
  const unsubscribe = hub.onMessage((event) => {
    if (event.type === "noteon") held.set(event.note, event.velocity);
    else if (event.type === "noteoff") held.delete(event.note);
    else if (event.type === "cc") {
      if (event.controller === 64) sustain = event.value >= 64;
      lastCc = `CC${event.controller} = ${event.value} (ch ${event.channel})`;
    } else if (event.type === "pitchbend") bend = event.value;
    else return;
    paint();
  });
  paint();
  const dispose = () => { unsubscribe(); root.remove(); };
  signal.addEventListener("abort", dispose, { once: true });
  return { dispose };
}
