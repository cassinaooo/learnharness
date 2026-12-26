# MIDI Practice

A trusted-local Core LearnHarness plugin for music practice over **Web MIDI**. The agent
writes JavaScript modules in the project's `lib/`, mounts them inline in the chat or in the
**MIDI Practice** view, and receives each exercise's result as a zero-token background job
delivery.

Plugins are not sandboxed. This one deliberately gives teacher/practice/prober/free agents an
**unrestricted shell** in the project folder, plus file tools confined to that folder, and
registers a free-form **Chat** session kind (`midi-practice:chat`) for open-ended MIDI sessions
without the teaching/practice harness. Enable it only for projects where you want that.

![MIDI Practice dual-deck exercise](../../docs/assets/midi-practice-exercise.png)

![MIDI Practice completed exercise result and coaching feedback](../../docs/assets/midi-practice-feedback.png)

## Layout and data

- Project folder = the parent of the app data directory (`learn <folder>` → `<folder>`).
  In a plain checkout run (`data/`), that is the checkout itself.
- `lib/`: the agent's reusable modules. On activation the plugin copies its seed modules
  (`theory.js`, `compare.js`, `play.js`, `sequence-exercise.js`) **only when a file of that
  name is absent**. It never overwrites.
- Settings (ports, channel, metronome) and exercise reports live in
  `<learning data>/core-plugin-data/midi-practice/`.

## Agent tools

`file_read`, `file_write`, `file_edit`, `file_list` (relative to the project; writes inside
the app data directory are refused), `shell_run` (bash, 120s default / 600s max, 64KB
output caps), `proc_start` / `proc_read` / `proc_stop` / `proc_list` (1MB ring buffer,
killed when the server stops), `midi_show`, `midi_exercise` (in-process background tool),
`midi_ports`.
The system prompt carries the live `lib/` catalog (path + first-line `// header`).

Every note passed through `midi_show`, `midi_exercise`, `api.schedule`, or `parseSequence`
requires explicit piano fingering (`"R1"`–`"R5"`, `"L1"`–`"L5"`, or `{ hand, finger }`).

## Modules

```js
// one-line description shown in the catalog
export function mount(el, api, args) {
  const deck = api.ui.dualDeck(el, { from: 48, to: 72, events: args.events, bpm: 90 });
  api.midi.onMessage((e) => { /* noteon/noteoff/cc/pitchbend… */ });
  return () => {}; // optional cleanup
}
```

`api` provides MIDI in/out (`api.midi`), a lookahead `api.schedule`, `api.metronome`
(channel/notes from Settings), `api.recorder`, `api.ui.dualDeck` (aligned Example + You
Canvas 2D keybeds with optional falling-notes tracks, fingering badges, and timing feedback),
`api.ui.attemptSummary`, `api.ui.keyboard` / `liveNotes` / `button` / `markdown`,
`api.importLib`, and `api.finish(result)` for live `midi_exercise` mounts.
Relative imports between `lib/` modules and `https://` imports work; bare imports do not.

## Exercise flow

`midi_exercise` uses LearnHarness's zero-token in-process `createBackgroundTool` (`run`) path
— no relay LLM subagent is spawned. The inline card (or the view's stage) runs the module;
`api.finish` or **End** posts the report to the backend broker, and the formatted result
arrives in the chat as a separate steer message that starts the agent's next turn. Default
timeout 20 minutes (max 120). One running instance per exercise across windows (Web Locks).
Finished cards show the saved result and **Reopen** (practice replay, never reported).

## Develop

```sh
npm run sdk && npm install
npm run typecheck && npm test && npm run build
```
