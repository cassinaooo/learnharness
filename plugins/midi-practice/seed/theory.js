// Teoria: nomes de notas ↔ números MIDI, intervalos, escalas, acordes e inversões.

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export const FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
const LETTER = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/** 60 → "C4" (C4 = dó central = 60). `flats` usa bemóis. */
export function noteName(note, { flats = false, octave = true } = {}) {
  const name = (flats ? FLAT_NAMES : NOTE_NAMES)[((note % 12) + 12) % 12];
  return octave ? `${name}${Math.floor(note / 12) - 1}` : name;
}

/** "C4" | "Eb3" | "F#5" | "Dó4" → número MIDI. Sem oitava, assume 4. */
export function noteNumber(name) {
  const solfege = { do: "C", dó: "C", re: "D", ré: "D", mi: "E", fa: "F", fá: "F", sol: "G", la: "A", lá: "A", si: "B" };
  const m = String(name).trim().match(/^([A-Ga-g]|d[oó]|r[eé]|mi|f[aá]|sol|l[aá]|si)([#b♯♭]*)(-?\d+)?$/i);
  if (!m) throw new Error(`Nota inválida: ${name}`);
  const letter = (solfege[m[1].toLowerCase()] ?? m[1]).toUpperCase();
  let pc = LETTER[letter];
  for (const accidental of m[2]) pc += accidental === "#" || accidental === "♯" ? 1 : -1;
  const octave = m[3] === undefined ? 4 : Number(m[3]);
  return (octave + 1) * 12 + pc;
}

export const INTERVALS = {
  0: "uníssono", 1: "2ª menor", 2: "2ª maior", 3: "3ª menor", 4: "3ª maior", 5: "4ª justa",
  6: "trítono", 7: "5ª justa", 8: "6ª menor", 9: "6ª maior", 10: "7ª menor", 11: "7ª maior", 12: "oitava",
};

/** Nome do intervalo entre duas notas (compostos são reduzidos e marcados). */
export function intervalName(a, b) {
  const d = Math.abs(b - a);
  const simple = d % 12 === 0 && d > 0 ? 12 : d % 12;
  return d > 12 ? `${INTERVALS[simple]} (+${Math.floor((d - 1) / 12)} oit.)` : INTERVALS[simple];
}

export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  naturalMinor: [0, 2, 3, 5, 7, 8, 10],
  harmonicMinor: [0, 2, 3, 5, 7, 8, 11],
  melodicMinor: [0, 2, 3, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  locrian: [0, 1, 3, 5, 6, 8, 10],
  majorPentatonic: [0, 2, 4, 7, 9],
  minorPentatonic: [0, 3, 5, 7, 10],
  blues: [0, 3, 5, 6, 7, 10],
  chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};

/** Notas da escala a partir de `root` (número ou nome), subindo `octaves` oitavas e terminando na tônica. */
export function scale(root, type = "major", { octaves = 1, descending = false } = {}) {
  const r = typeof root === "number" ? root : noteNumber(root);
  const steps = SCALES[type];
  if (!steps) throw new Error(`Escala desconhecida: ${type}. Opções: ${Object.keys(SCALES).join(", ")}`);
  const notes = [];
  for (let o = 0; o < octaves; o++) for (const s of steps) notes.push(r + o * 12 + s);
  notes.push(r + octaves * 12);
  return descending ? notes.reverse() : notes;
}

export const CHORDS = {
  maj: [0, 4, 7], min: [0, 3, 7], dim: [0, 3, 6], aug: [0, 4, 8], sus2: [0, 2, 7], sus4: [0, 5, 7],
  maj7: [0, 4, 7, 11], "7": [0, 4, 7, 10], min7: [0, 3, 7, 10], m7b5: [0, 3, 6, 10], dim7: [0, 3, 6, 9],
  minMaj7: [0, 3, 7, 11], "6": [0, 4, 7, 9], min6: [0, 3, 7, 9], add9: [0, 4, 7, 14],
};

/** Acorde em `root` com `quality`; inversion 1 = 1ª inversão etc. */
export function chord(root, quality = "maj", { inversion = 0 } = {}) {
  const r = typeof root === "number" ? root : noteNumber(root);
  const shape = CHORDS[quality];
  if (!shape) throw new Error(`Acorde desconhecido: ${quality}. Opções: ${Object.keys(CHORDS).join(", ")}`);
  const notes = shape.map((s) => r + s);
  for (let i = 0; i < inversion; i++) notes.push(notes.shift() + 12);
  return notes;
}

/** Tenta nomear um conjunto de notas como acorde (ex.: [60,64,67] → "C maj"). */
export function identifyChord(notes) {
  const pcs = [...new Set(notes.map((n) => ((n % 12) + 12) % 12))];
  if (pcs.length < 2) return null;
  const bass = Math.min(...notes) % 12;
  for (const root of pcs) {
    const set = pcs.map((p) => (p - root + 12) % 12).sort((a, b) => a - b);
    for (const [quality, shape] of Object.entries(CHORDS)) {
      const target = [...new Set(shape.map((s) => s % 12))].sort((a, b) => a - b);
      if (target.length === set.length && target.every((v, i) => v === set[i])) {
        const name = `${noteName(root, { octave: false })} ${quality}`;
        return root === bass ? name : `${name}/${noteName(bass, { octave: false })}`;
      }
    }
  }
  return null;
}

/** Graus diatônicos (tríades) de uma tonalidade maior: I ii iii IV V vi vii°. */
export function diatonicTriads(root) {
  const s = scale(root, "major");
  const qualities = ["maj", "min", "min", "maj", "maj", "min", "dim"];
  const numerals = ["I", "ii", "iii", "IV", "V", "vi", "vii°"];
  return qualities.map((q, i) => ({ numeral: numerals[i], root: s[i], quality: q, notes: chord(s[i], q) }));
}
