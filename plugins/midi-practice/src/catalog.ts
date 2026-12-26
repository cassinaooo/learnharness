import fs from "node:fs/promises";
import path from "node:path";

export interface CatalogEntry { path: string; header: string | null }

const MAX_ENTRIES = 300;

/** Every .js module under lib/ with its one-line header comment (`// …` first line). */
export async function readCatalog(lib: string): Promise<CatalogEntry[]> {
  const entries: CatalogEntry[] = [];
  async function visit(dir: string): Promise<void> {
    let items;
    try { items = await fs.readdir(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entries.length >= MAX_ENTRIES) return;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) { if (item.name !== "node_modules" && !item.name.startsWith(".")) await visit(full); continue; }
      if (!item.isFile() || !item.name.endsWith(".js")) continue;
      let header: string | null = null;
      try {
        const handle = await fs.open(full, "r");
        try {
          const { bytesRead, buffer } = await handle.read(Buffer.alloc(400), 0, 400, 0);
          const first = buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0]!.trim();
          if (first.startsWith("//")) header = first.replace(/^\/\/\s*/, "").trim() || null;
        } finally { await handle.close(); }
      } catch { /* unreadable: list without header */ }
      entries.push({ path: path.relative(lib, full).split(path.sep).join("/"), header });
    }
  }
  await visit(lib);
  return entries;
}

export function formatCatalog(entries: CatalogEntry[]): string {
  if (!entries.length) return "(lib/ is empty)";
  return entries.map((e) => `- lib/${e.path} — ${e.header ?? "(NO HEADER: add a one-line `// …` comment on line 1)"}`).join("\n");
}

export function instructionsText(catalog: string): string {
  return `## MIDI Practice (plugin)

You are teaching music to a learner practicing on a USB/MIDI keyboard or controller connected to their computer, and the browser speaks MIDI with it via Web MIDI. Everything you send over MIDI plays on the configured MIDI output device: demos, metronome, and accompaniment. Input can include key notes, pads, CCs (knobs/faders), pitch bend, and sustain (CC64).

### Project folder
You work inside a project folder. \`file_read\`/\`file_write\`/\`file_edit\`/\`file_list\` use paths relative to it. \`.learnharness/\` holds app data (readable, never writable). \`shell_run\` and \`proc_*\` run bash with cwd in this folder.

### Finger notation (default required; opt-out for long/chordal sequences)
- By default, **every note** passed in \`midi_show\`, \`midi_exercise\`, \`parseSequence\`, or \`api.schedule\` **MUST** specify hand and finger using standard piano fingering:
  - Compact string: \`fingering: "R1"\`–\`"R5"\` (right hand, thumb=1..pinky=5) or \`"L1"\`–\`"L5"\` (left hand, thumb=1..pinky=5).
  - Or explicit fields: \`{ hand: "R" | "L", finger: 1 | 2 | 3 | 4 | 5 }\`.
  - \`args.events\` example: \`[{ note: "C4", beat: 0, duration: 1, fingering: "R1" }, { note: "D4", beat: 1, duration: 1, fingering: "R2" }]\`.
  - \`args.notes\` (chord) example: \`[[{ note: "C3", fingering: "L5" }, { note: "G3", fingering: "L1" }], { note: "E4", fingering: "R3" }]\`.
- **Opt-out for long sequences or dense chord progressions**: when per-note finger numbers would be cluttered or confusing (e.g., multi-bar chord progressions, voicings, or long passages), set \`fingering: false\` in \`args\` (or \`{ fingering: false }\` in \`api.schedule\`). You can still optionally tag notes with \`hand: "L" | "R"\` for left/right hand color coding, or omit \`hand\` altogether.
- Without \`fingering: false\`, APIs reject calls missing valid finger notation (metronome is exempt). Always choose idiomatic, ergonomic piano fingerings when enabled.

### lib/ library (reuse before creating)
UIs, exercises, and demos are browser ESM JavaScript modules in \`lib/\`. Check the catalog below before writing code. Reuse, parameterize, or extend an existing module instead of duplicating it. Rules:
- Every module begins with a one-line \`// <what it does>\` header (shown in the catalog).
- Relative imports between \`lib/\` modules (\`import { scale } from "./theory.js"\`) and \`https://\` URLs work; bare imports do not.
- UI module: \`export function mount(el, api, args)\`, optionally returning a cleanup function.
- \`api\`: \`api.midi\` (\`onMessage(cb)\`, \`send\`, \`noteOn\`, \`noteOff\`, \`cc\`, \`allNotesOff\`, \`now\`, \`status\`), \`api.schedule(events, {bpm, startAt?, fromBeat?, fingering?})\` (requires \`hand\`+\`finger\`/\`fingering\` unless \`fingering: false\`), \`api.metronome({bpm, beatsPerBar, startAt?, bars?, muted?})\`, \`api.beatMs(bpm)\`, \`api.recorder()\`, \`api.ui.dualDeck(el, {from, to, events, bpm, beatsPerBar?, showTrack?, showFingering?, toleranceBeats?, ignoreOctave?})\` (aligned Example + You keybeds with falling-notes tracks, ghost hit markers, pause/resume, optional fingering, and visual feedback), \`api.ui.attemptSummary(el, data)\`, \`api.ui.keyboard(el, opts)\`, \`api.ui.liveNotes(el)\`, \`api.ui.button(el, props)\`, \`api.ui.markdown(el, text)\`, \`api.importLib("x.js")\`, \`api.finish(result)\` (only in \`midi_exercise\`), and \`api.signal\`.

### Tools
- \`midi_show({module, args?, where})\`: mounts a \`lib/\` module and returns immediately. Use for demos, exploration, and non-reporting UIs.
- \`midi_exercise({module, args?, where, timeoutMin?})\`: mounts an exercise module and waits for the learner. The \`api.finish\` report arrives later as a separate message and wakes your next turn. After calling it, end your turn and wait.
- \`where: "inline"\` renders a card in chat. \`where: "view"\` targets the dedicated "MIDI Practice" page.
- \`midi_ports\`: inspects Web MIDI access, available ports, and configured input/output.

### Current lib/ catalog
${catalog}`;
}
