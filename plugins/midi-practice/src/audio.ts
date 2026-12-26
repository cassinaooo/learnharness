/** Sample-accurate Web Audio API metronome click synthesizer (computer audio). */

interface ScheduledClick {
  stop(): void;
}

class ClickEngine {
  private ctx: AudioContext | null = null;
  private pending = new Set<ScheduledClick>();

  private ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    if (!this.ctx || this.ctx.state === "closed") this.ctx = new Ctor();
    if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => { /* gesture required */ });
    return this.ctx;
  }

  /** Resume AudioContext synchronously inside a user gesture handler. */
  unlock(): void {
    this.ensureContext();
  }

  /** Schedule one crisp woodblock-style click at `atPerfMs` (performance.now() timeline). */
  schedule(atPerfMs: number, accent: boolean): () => void {
    const ctx = this.ensureContext();
    if (!ctx) return () => {};
    const deltaSec = Math.max(0, (atPerfMs - performance.now()) / 1000);
    const t = ctx.currentTime + deltaSec;
    const dur = accent ? 0.048 : 0.036;

    // Warm pitched woodblock body + subtle crisp transient.
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(accent ? 1320 : 880, t);
    osc.frequency.exponentialRampToValueAtTime(accent ? 880 : 620, t + 0.018);

    const peak = accent ? 0.38 : 0.24;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(peak, t + 0.0015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    osc.connect(gain);
    gain.connect(ctx.destination);

    let done = false;
    const entry: ScheduledClick = {
      stop: () => {
        if (done) return;
        done = true;
        this.pending.delete(entry);
        try { osc.stop(); } catch { /* already stopped */ }
        try { osc.disconnect(); gain.disconnect(); } catch { /* ignored */ }
      },
    };
    this.pending.add(entry);
    osc.onended = () => {
      if (done) return;
      done = true;
      this.pending.delete(entry);
      try { osc.disconnect(); gain.disconnect(); } catch { /* ignored */ }
    };

    try {
      osc.start(t);
      osc.stop(t + dur + 0.005);
    } catch {
      entry.stop();
    }
    return entry.stop;
  }
}

export const clickAudio = new ClickEngine();
