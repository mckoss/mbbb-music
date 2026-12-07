// Parts derived from other parts of the same score (PLAN.md Phase 2): E-flat
// alto horn parts transcribed from trombone parts, and B-flat trumpet
// transpositions of alto sax parts (for when the saxes are missing; shown as a
// "read as" option on the sax part, not as trumpet parts of their own).
//
// The trombone part is concert pitch in bass clef. Its alto horn version is the
// same music up a major sixth (`\transpose es c'`) in treble clef. Transposition
// is exact; the judgment call is range, so each phrase (the notes between two
// rests) may move by an octave when that keeps more of it playable, and every
// moved phrase is reported by bar so an arranger can check it.
//
// Works on musicxml2ly output written with --absolute, after the fixup rules,
// so every pitch token carries its own octave.

import { detectInstrument, translatePartName } from '../sync/instruments.js';

/** Semitones from a trombone's sounding pitch to the alto horn's written pitch. */
export const HORN_FROM_TROMBONE = 9;

/**
 * Comfortable written range for the band's alto horn players, as MIDI notes
 * (G3 to G5). PLAN.md lists the players' real ranges as an open question;
 * until then this is the range-fit target.
 */
export const ALTO_HORN_RANGE = { low: 55, high: 79 };

const STEP = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
const ALTER = { isis: 2, is: 1, '': 0, es: -1, eses: -2 };

// Dutch note names: a letter plus -is/-isis/-es/-eses, and the short forms
// LilyPond (and musicxml2ly) write for E♭ and A♭: es, eses, as, ases.
const PITCH_NAMES = new Map();
for (const l of 'abcdefg') for (const [suf, alt] of Object.entries(ALTER)) PITCH_NAMES.set(l + suf, STEP[l] + alt);
for (const [name, v] of [['es', 3], ['eses', 2], ['as', 8], ['ases', 7]]) PITCH_NAMES.set(name, v);
const NAME_ALT = [...PITCH_NAMES.keys()].sort((x, y) => y.length - x.length).join('|');
const PITCH_RE = new RegExp(`^(${NAME_ALT})([',]*)(?![A-Za-z])`);
const TRANSPOSITION_RE = new RegExp(`\\\\transposition\\s+(?:${NAME_ALT})[',]*(?![A-Za-z])`, 'g');

/**
 * True for a tenor trombone part (not bass trombone), by its score name.
 *
 * @param {string} name
 */
export function isTromboneSource(name) {
  if (/\bbass\b/i.test(name)) return false;
  if (/\b(?:trombone|tbn|trb)/i.test(name)) return true;
  return detectInstrument(translatePartName(name))?.slug === 'trombone';
}

/**
 * The player-facing name of the horn part made from `tromboneName`, keeping its
 * part number: "Trombone 1" → "Alto Horn E♭ (from Trombone 1)".
 *
 * @param {string} tromboneName
 */
export function hornName(tromboneName) {
  const num = String(tromboneName).match(/(\d+)/)?.[1];
  return `Alto Horn E♭ (from Trombone${num ? ` ${num}` : ''})`;
}

/**
 * Tokenize the pitches and rests of a LilyPond music body (absolute pitches).
 * Strings, comments, markup blocks and Scheme expressions are skipped; the key
 * signature's tonic is not a note. Bar numbers come from musicxml2ly's `% n`
 * comments and `\barNumberCheck #n`.
 *
 * @param {string} body
 * @returns {Array<{ type: 'pitch', start: number, end: number, marksStart: number, midi: number, octave: number, cue: boolean, bar: number } | { type: 'rest', bar: number }>}
 */
export function scanNotes(body) {
  const tokens = [];
  let bar = 1;
  let skipNextPitch = false;
  let cue = false;
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '"') {
      let j = i + 1;
      while (j < body.length && body[j] !== '"') j += body[j] === '\\' ? 2 : 1;
      i = j + 1;
      continue;
    }
    if (c === '%') {
      const nl = body.indexOf('\n', i);
      const j = nl < 0 ? body.length : nl;
      const n = body.slice(i, j).match(/^%\s*(\d+)/);
      if (n) bar = Number(n[1]);
      i = j;
      continue;
    }
    if (c === '#') {
      if (body[i + 1] === '(') {
        let depth = 0;
        let j = i + 1;
        for (; j < body.length; j++) {
          if (body[j] === '(') depth++;
          else if (body[j] === ')' && --depth === 0) break;
        }
        i = j + 1;
      } else {
        const m = body.slice(i).match(/^#'?[^\s{}<>]*/);
        i += m ? m[0].length : 1;
      }
      continue;
    }
    if (c === '\\') {
      const word = body.slice(i).match(/^\\[A-Za-z]+/)?.[0] ?? '\\';
      if (word === '\\markup') {
        const open = body.indexOf('{', i);
        let depth = 0;
        let j = open;
        for (; open >= 0 && j < body.length; j++) {
          if (body[j] === '{') depth++;
          else if (body[j] === '}' && --depth === 0) break;
        }
        i = open < 0 ? i + word.length : j + 1;
        continue;
      }
      if (word === '\\key' || word === '\\transposition') skipNextPitch = true;
      if (word === '\\mbbbCue') cue = true;
      if (word === '\\barNumberCheck') {
        const n = body.slice(i).match(/^\\barNumberCheck\s*#(\d+)/);
        if (n) bar = Number(n[1]);
      }
      i += word.length;
      continue;
    }
    const prev = i === 0 ? ' ' : body[i - 1];
    if (/[\s<{(\[~|]/.test(prev)) {
      if (/[rRs]/.test(c) && /^[rRs](?=[\d\s|}>*.]|$)/.test(body.slice(i))) {
        tokens.push({ type: 'rest', bar });
        i++;
        continue;
      }
      const m = /[a-g]/.test(c) && body.slice(i).match(PITCH_RE);
      if (m) {
        const after = body.slice(i + m[0].length).match(/^(\d+\.*(?:\*\d+(?:\/\d+)?)?)?\s*\\rest(?![A-Za-z])/);
        if (after) {
          tokens.push({ type: 'rest', bar });
        } else if (skipNextPitch) {
          skipNextPitch = false;
        } else {
          const ups = (m[2].match(/'/g) ?? []).length;
          const downs = (m[2].match(/,/g) ?? []).length;
          const octave = ups - downs;
          tokens.push({
            type: 'pitch',
            start: i,
            end: i + m[0].length,
            marksStart: i + m[0].length - m[2].length,
            midi: 48 + 12 * octave + PITCH_NAMES.get(m[1]),
            octave,
            cue,
            bar,
          });
          cue = false;
        }
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  return tokens;
}

const marks = (octave) => (octave > 0 ? "'".repeat(octave) : ','.repeat(-octave));

/**
 * Move whole phrases by octaves so the transposed part sits in range. A phrase
 * is the run of notes between rests. For each, the shift (none, up, or down an
 * octave) that leaves the fewest notes outside `range` once transposed by
 * `interval` wins; no shift wins ties, then up. Cue notes move with their
 * phrase but don't vote.
 *
 * @param {string} body  Music text (absolute pitches).
 * @param {{ interval: number, range: { low: number, high: number } }} opts
 * @returns {{ text: string, moved: Array<{ from: number, to: number, octaves: number }>, outOfRange: number }}
 */
export function rangeFit(body, { interval, range }) {
  const phrases = [];
  let cur = [];
  for (const t of scanNotes(body)) {
    if (t.type === 'rest') {
      if (cur.length) phrases.push(cur);
      cur = [];
    } else cur.push(t);
  }
  if (cur.length) phrases.push(cur);

  const outside = (notes, shift) =>
    notes.filter((n) => !n.cue).filter((n) => {
      const w = n.midi + interval + 12 * shift;
      return w < range.low || w > range.high;
    }).length;

  const edits = [];
  const moved = [];
  let outOfRange = 0;
  for (const notes of phrases) {
    let best = 0;
    let bestOut = outside(notes, 0);
    for (const shift of [1, -1]) {
      const o = outside(notes, shift);
      if (o < bestOut) {
        best = shift;
        bestOut = o;
      }
    }
    outOfRange += bestOut;
    if (!best) continue;
    moved.push({ from: notes[0].bar, to: notes[notes.length - 1].bar, octaves: best });
    for (const n of notes) edits.push({ at: n.marksStart, end: n.end, text: marks(n.octave + best) });
  }
  let text = body;
  for (const e of edits.sort((a, b) => b.at - a.at)) text = text.slice(0, e.at) + e.text + text.slice(e.end);
  return { text, moved, outOfRange };
}

/**
 * Comfortable written range for a B-flat trumpet reading a sax part, as MIDI
 * notes (F♯3 to A5).
 */
export const TRUMPET_RANGE = { low: 54, high: 81 };

/** Semitones from an alto sax's written pitch to a trumpet's written pitch. */
export const TRUMPET_FROM_ALTO_SAX = -7;

/**
 * True for an alto sax part, by its score name.
 *
 * @param {string} name
 */
export function isAltoSaxSource(name) {
  return detectInstrument(translatePartName(name))?.slug === 'alto-sax';
}

/** "Alto Sax 1" → "Alto Sax 1 for Trumpet B♭". */
export function trumpetName(saxName) {
  return `${String(saxName).trim()} for Trumpet B♭`;
}

/**
 * One voice variable rewritten for another instrument: the clef replaced, the
 * music wrapped in `\transpose`, and phrases range-fitted for the new
 * instrument. Its `\transposition` (the source's sounding pitch) is dropped:
 * derived parts are engraved, never played, so it would only mislead.
 */
function deriveVoice(prefix, name, varText, { transpose, interval, range }) {
  const open = varText.indexOf('{');
  let body = varText.slice(open).replace(/\\clef\s+(?:"[^"]*"|[A-Za-z_^0-9]+)/g, '\\clef "treble"');
  body = body.replace(TRANSPOSITION_RE, '');
  const fit = rangeFit(body, { interval, range });
  const v = `${prefix}${name}`;
  return { name: v, text: `${v} = \\transpose ${transpose} ${fit.text}`, moved: fit.moved, outOfRange: fit.outOfRange };
}

/**
 * Build the alto horn version of one trombone voice variable.
 *
 * @param {string} name     The trombone voice variable name.
 * @param {string} varText  Its full `Name = { … }` text (absolute pitches).
 * @returns {{ name: string, text: string, moved: Array<{ from: number, to: number, octaves: number }>, outOfRange: number }}
 */
export function hornVoice(name, varText) {
  return deriveVoice('AltoHorn', name, varText, {
    transpose: "es c'",
    interval: HORN_FROM_TROMBONE,
    range: ALTO_HORN_RANGE,
  });
}

/**
 * Build the B-flat trumpet version of one alto sax voice variable. The sax
 * part is at written pitch (musicxml2ly keeps `\transposition es`). A sax
 * sounds a major sixth below its written note and a trumpet a major second
 * below, so the trumpet reads the same sounding music a perfect fifth lower
 * (`\transpose c' f`): a sax part in F major becomes a trumpet part in B♭.
 *
 * @param {string} name
 * @param {string} varText
 */
export function trumpetVoice(name, varText) {
  return deriveVoice('Trumpet', name, varText, {
    transpose: "c' f",
    interval: TRUMPET_FROM_ALTO_SAX,
    range: TRUMPET_RANGE,
  });
}

/**
 * Whether a LilyPond build of `tune` should add alto horn parts: only when the
 * band has no alto horn part of its own (current, or masked by an earlier
 * build). Horn parts from a previous LilyPond build don't count.
 *
 * @param {{ parts?: Array<{ instrumentSlug?: string, source?: string | null }>, masked?: Array<{ instrumentSlug?: string, source?: string | null }> }} tune
 */
export function needsAltoHorn(tune) {
  const all = [...(tune.parts ?? []), ...(tune.masked ?? [])];
  return !all.some((p) => p.instrumentSlug === 'alto-horn' && !String(p.source ?? '').startsWith('lilypond'));
}

// ── "Read as": any pitched part, transposed on demand for another instrument ──

/**
 * How each instrument reads: the pitch its written middle C sounds (LilyPond's
 * `\transposition` pitch), its clef, and a comfortable written range (MIDI
 * notes) to fit the octave to. The band's trombone, euphonium and tuba parts
 * are concert pitch in bass clef ("B♭" in their labels is the instrument's own
 * pitch, not the notation).
 *
 * @type {Record<string, { pitch: string, clef: string, range: { low: number, high: number } }>}
 */
export const READ_AS = {
  flute: { pitch: "c'", clef: 'treble', range: { low: 60, high: 91 } },
  melodica: { pitch: "c'", clef: 'treble', range: { low: 53, high: 84 } },
  clarinet: { pitch: 'bes', clef: 'treble', range: { low: 52, high: 84 } },
  'soprano-sax': { pitch: 'bes', clef: 'treble', range: { low: 58, high: 84 } },
  'alto-sax': { pitch: 'es', clef: 'treble', range: { low: 58, high: 84 } },
  'tenor-sax': { pitch: 'bes,', clef: 'treble', range: { low: 58, high: 84 } },
  'bari-sax': { pitch: 'es,', clef: 'treble', range: { low: 57, high: 84 } },
  trumpet: { pitch: 'bes', clef: 'treble', range: TRUMPET_RANGE },
  'alto-horn': { pitch: 'es', clef: 'treble', range: ALTO_HORN_RANGE },
  mellophone: { pitch: 'f', clef: 'treble', range: { low: 55, high: 79 } },
  'french-horn': { pitch: 'f', clef: 'treble', range: { low: 53, high: 79 } },
  trombone: { pitch: "c'", clef: 'bass', range: { low: 40, high: 67 } },
  euphonium: { pitch: "c'", clef: 'bass', range: { low: 40, high: 67 } },
  tuba: { pitch: "c'", clef: 'bass', range: { low: 28, high: 58 } },
};

/** A LilyPond absolute pitch ("bes,", "c'") as { name, octave, midi }. */
function parsePitch(text) {
  const m = String(text).match(PITCH_RE);
  if (!m) throw new Error(`Not a pitch: ${text}`);
  const octave = (m[2].match(/'/g) ?? []).length - (m[2].match(/,/g) ?? []).length;
  return { name: m[1], octave, midi: 48 + 12 * octave + PITCH_NAMES.get(m[1]) };
}

/** MIDI note of a LilyPond absolute pitch (middle C, "c'", is 60). */
export const pitchMidi = (text) => parsePitch(text).midi;

/**
 * The pitch a voice's written middle C sounds: its `\transposition`, or middle
 * C (concert pitch) when it has none — what the build's own MIDI plays.
 *
 * @param {string} varText
 */
export function soundingPitch(varText) {
  const m = String(varText).match(new RegExp(`\\\\transposition\\s+((?:${NAME_ALT})[',]*)(?![A-Za-z])`));
  return m ? m[1] : "c'";
}

/**
 * The whole-part octave that suits the target best: fewest notes outside its
 * range, then the smallest move (the tune stays nearest where it sounded).
 *
 * @param {string[]} bodies   The staff's voices (absolute pitches).
 * @param {number} interval   Semitones from written source to written target, before any octave.
 * @param {{ low: number, high: number }} range
 * @returns {number} octaves to add
 */
export function pickOctave(bodies, interval, range) {
  const notes = bodies.flatMap((b) => scanNotes(b)).filter((t) => t.type === 'pitch' && !t.cue);
  if (!notes.length) return 0;
  const mid = (range.low + range.high) / 2;
  let best = 0;
  let bestScore = [Infinity, Infinity, Infinity];
  for (const k of [0, 1, -1, 2, -2, 3, -3, 4, -4]) {
    let out = 0;
    let far = 0;
    for (const n of notes) {
      const w = n.midi + interval + 12 * k;
      if (w < range.low || w > range.high) out++;
      far += Math.abs(w - mid);
    }
    const score = [out, Math.abs(k), far];
    if (score[0] < bestScore[0] || (score[0] === bestScore[0] && (score[1] < bestScore[1] || (score[1] === bestScore[1] && score[2] < bestScore[2])))) {
      best = k;
      bestScore = score;
    }
  }
  return best;
}

/**
 * One voice variable rewritten to be read on `to`, sounding as written. With
 * `fit`, phrases may also move an octave each to stay in range (reported in
 * `moved`); without it the whole part keeps the one octave given.
 *
 * @param {string} prefix   Prefix of the new variable's name.
 * @param {string} name     The source voice variable.
 * @param {string} varText  Its `Name = { … }` text (absolute pitches).
 * @param {{ to: string, source: string, octave: number, fit: boolean }} opts
 *   `source`: the staff's sounding pitch (soundingPitch); `octave`: octaves added.
 */
export function readAsVoice(prefix, name, varText, { to, source, octave, fit }) {
  const target = READ_AS[to];
  if (!target) throw new Error(`No reading for ${to}`);
  const src = parsePitch(source);
  const tgt = parsePitch(target.pitch);
  const interval = src.midi - tgt.midi + 12 * octave;
  const open = varText.indexOf('{');
  let body = varText.slice(open).replace(/\\clef\s+(?:"[^"]*"|[A-Za-z_^0-9]+)/g, `\\clef "${target.clef}"`);
  body = body.replace(TRANSPOSITION_RE, '');
  const res = fit ? rangeFit(body, { interval, range: target.range }) : { text: body, moved: [], outOfRange: 0 };
  if (!fit) {
    res.outOfRange = scanNotes(body).filter((t) => t.type === 'pitch' && !t.cue && (t.midi + interval < target.range.low || t.midi + interval > target.range.high)).length;
  }
  const v = `${prefix}${name}`;
  const toPitch = `${src.name}${marks(src.octave + octave)}`;
  return { name: v, text: `${v} = \\transpose ${target.pitch} ${toPitch} ${res.text}`, moved: res.moved, outOfRange: res.outOfRange };
}
