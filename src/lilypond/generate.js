// Build LilyPond sources for every output of one song from the parsed
// musicxml2ly conversion: the full score, each part in each print format, and a
// MIDI score for audio. All of them share one "music" section — the voice
// variables, with the fixup rules applied — and differ only in header, paper,
// and the \score block around the staves.

import { parseConverted } from './lyparse.js';
import { keyNone, splitPianoStaves, layoutBreaks, mergeRests, drumify, drumStaff, flatNames, drumFamily, setInstrumentName, cueNotes, lyricsFix, leadingGrace, systemText, CUE_LAYOUT_DEF, CUE_MIDI_DEF } from './fixups.js';
import { slugify } from '../sync/slugify.js';
import { isTromboneSource, hornName, hornVoice, READ_AS, pickOctave, pitchMidi, readAsVoice, soundingPitch } from './derive.js';
import { DEFAULT_KEY_BY_SLUG, detectInstrument, detectKey, detectPartNumbers, instrumentLabel, translatePartName } from '../sync/instruments.js';
import { FORMATS } from '../scores/formats.js';
import { sectionDefs } from './sections.js';
import { marksFor, MARKS_ONLY_DEF } from './system-marks.js';

export const LILYPOND_VERSION = '2.24.3';

/**
 * The General MIDI sound (LilyPond's instrument name) and stereo position
 * (-1 left … 1 right) of each instrument in the band MP3. musicxml2ly drops the
 * MusicXML's MIDI program, and LilyPond plays a staff with no midiInstrument
 * as piano, so every pitched staff gets one. General MIDI has no euphonium or
 * alto horn: euphonium plays as trombone, alto horn and mellophone as French
 * horn. The positions seat woodwinds left, trumpets and horns centre,
 * low brass right; drums stay centred.
 */
export const MIDI_SOUND = {
  flute: ['flute', -0.6],
  clarinet: ['clarinet', -0.5],
  'soprano-sax': ['soprano sax', -0.45],
  'alto-sax': ['alto sax', -0.35],
  'tenor-sax': ['tenor sax', -0.25],
  'bari-sax': ['baritone sax', -0.15],
  melodica: ['harmonica', -0.5],
  trumpet: ['trumpet', -0.1],
  'french-horn': ['french horn', 0.15],
  mellophone: ['french horn', 0.15],
  'alto-horn': ['french horn', 0.2],
  trombone: ['trombone', 0.4],
  euphonium: ['trombone', 0.4],
  tuba: ['tuba', 0.1],
};

/**
 * Set a pitched staff's MIDI sound and pan from its part name (unrecognised
 * instruments keep LilyPond's default). Replaces any midiInstrument already set.
 *
 * @param {string} staffText  A `\new Staff … << … >>` expression.
 * @param {string} partName
 * @returns {string}
 */
export function setMidiSound(staffText, partName) {
  const sound = MIDI_SOUND[detectInstrument(translatePartName(partName))?.slug ?? ''];
  if (!sound) return staffText;
  const [instrument, pan] = sound;
  const set = `\\set Staff.midiInstrument = "${instrument}" \\set Staff.midiPanPosition = #${pan}`;
  const t = staffText.replace(/\\set\s+Staff\.midiInstrument\s*=\s*"[^"]*"\s*(\\set\s+Staff\.midiPanPosition\s*=\s*#-?[\d.]+\s*)?/g, '');
  return t.replace(/^(\\new\s+Staff\b(?:\s*=\s*"[^"]*")?(?:\s*\\with\s*\{[^}]*\})?\s*<<)/, `$1\n            ${set}`);
}

/**
 * Staff sizes (LilyPond points: the staff's height) for a part's fit search:
 * the same ladder of staff spaces as the MuseScore-built parts
 * (`src/scores/formats.js`), smallest first. A part is engraved at the
 * smallest to find the fewest pages it needs, then at the largest size that
 * still fits those pages, so short parts get big notes.
 *
 * @param {{ fit?: { ladder: number[] } }} fmt
 * @returns {number[]}
 */
function ptLadder(fmt) {
  return (fmt.fit?.ladder ?? []).map((mm) => Math.round(((mm * 4 * 72) / 25.4) * 10) / 10);
}

/** Print formats, mirroring the app's PrintFormat taxonomy (letter, lyre). */
export const LY_FORMATS = {
  // Music stand: US Letter, ~1.75 mm staff space (the engraving standard). The
  // 1" top band is left empty for the app-owned header stamped afterwards
  // (src/scores/stamp.js), exactly as on the MuseScore-built parts.
  letter: {
    staffSize: 20,
    paper: [
      'paper-width = 8.5\\in',
      'paper-height = 11\\in',
      'top-margin = 1.0\\in',
      'bottom-margin = 0.5\\in',
      'left-margin = 0.6\\in',
      'right-margin = 0.6\\in',
      'ragged-last-bottom = ##t',
    ],
    compactTitle: false,
    ladder: ptLadder(FORMATS.letter),
  },
  // Lyre card: 7×5.5 in, pinned to the top-left of a portrait Letter sheet
  // (same physical layout as the MuseScore-built lyre parts) at ~1.35 mm staff
  // space; a 0.5" top band for the stamped one-line "Title - Part" header.
  lyre: {
    staffSize: 15.5,
    paper: [
      'paper-width = 8.5\\in',
      'paper-height = 11\\in',
      'top-margin = 0.5\\in',
      'left-margin = 0.25\\in',
      'right-margin = 1.75\\in',
      'bottom-margin = 5.75\\in',
      'ragged-last-bottom = ##t',
    ],
    compactTitle: true,
    ladder: ptLadder(FORMATS.lyre),
  },
};

/** The header/date stamp's page geometry per format (points), for stampCorners. */
export const LYRE_TRIM = { width: 7 * 72, height: 5.5 * 72 };

// LilyPond prints no title block, page numbers or tagline of its own: the
// app-owned header and render date are stamped on afterwards, the same as on
// MuseScore-built parts, so both generators' PDFs look alike.
const NO_TITLES = [
  'print-page-number = ##f',
  'bookTitleMarkup = ##f',
  'scoreTitleMarkup = ##f',
  'oddHeaderMarkup = ##f',
  'evenHeaderMarkup = ##f',
  'oddFooterMarkup = ##f',
  'evenFooterMarkup = ##f',
];

/** Escape a string for a LilyPond "string literal". */
const lyString = (s) => JSON.stringify(String(s ?? ''));

/**
 * The header fields worth keeping from musicxml2ly's \header (composer etc.),
 * as a map. The title always comes from the catalog instead.
 *
 * @param {string|null} header
 */
function headerFields(header) {
  const out = {};
  if (!header) return out;
  for (const m of header.matchAll(/^\s*(composer|arranger|subtitle|poet|lyricist)\s*=\s*"((?:[^"\\]|\\.)*)"/gm)) {
    const v = m[2].trim();
    if (v && !/^untitled/i.test(v)) out[m[1]] = v;
  }
  return out;
}

/**
 * A filename-safe, catalog-recognizable slug for one part, matching the
 * MuseScore builder's naming (instrument[-key][-partN]) so the catalog detects
 * the instrument from the generated filename. Drum-family parts keep their own
 * name ("drums-snare-drum") so snare, tenors and bass stay distinct.
 *
 * @param {string} partName
 * @param {number} index
 */
export function partSlug(partName, index) {
  const name = translatePartName(partName || '');
  // A bass clarinet is not the band's clarinet part: named so the catalog
  // files it as an extra part instead of a second clarinet chart.
  const bassClarinet = /\bbass\s+clarinet/i.test(name);
  const inst = bassClarinet ? null : detectInstrument(name);
  const bits = [];
  if (bassClarinet) bits.push('bass-cl');
  else if (!inst) bits.push(slugify(name) || `part${index + 1}`);
  else if (inst.slug === 'drums') bits.push('drums', slugify(name.replace(/\bdrums?\b/gi, '').trim()) || `part${index + 1}`);
  else bits.push(inst.slug);
  const key = inst ? detectKey(name) : null;
  if (key) bits.push(key);
  const nums = detectPartNumbers(name);
  if (nums.length) bits.push(`part${nums.join('-')}`);
  return bits.join('-').replace(/-+/g, '-');
}

/**
 * Orchestral instruments nobody in the band plays: they stay in the full score
 * and the audio, but no part is engraved for them.
 */
export const NOT_IN_BAND = /\b(?:violins?|violas?|(?:violon)?cell(?:o|os|i)|contrabass(?:es)?|double\s+bass(?:es)?|string\s+bass|oboes?|english\s+horn|bassoons?|bass\s+clarinets?|harp|timpani)\b/i;

/**
 * @typedef {Object} PartPlan
 * @property {string} name   Display name of the part (from the score).
 * @property {string} slug   Unique filename slug.
 * @property {string} staff  The fixed-up `\new Staff …` / `\new DrumStaff …` text.
 * @property {boolean} drums
 * @property {boolean} [scoreOnly]  Not a band instrument (NOT_IN_BAND): in the score and audio, no part of its own.
 * @property {boolean} [partOnly]  A player's own line of a shared staff: engraved as a part, left out of the score and audio.
 * @property {string} [derivedFrom]  Source part name of a derived (alto horn) part.
 * @property {Array<{ from: number, to: number, octaves: number }>} [moved]  Phrases range-fitted by octave.
 * @property {number} [outOfRange]  Notes still outside the target range.
 * @property {{ from: string, to: string, partNumber: number | null, octave?: number }} [transposition]
 *   Set on a part that is another instrument's part, transposed to be read on
 *   `to` (offered as a "read as" option, never as a part of its own).
 */

/**
 * @typedef {Object} SongSources
 * @property {string} music       Shared section: scheme defs + fixed-up variables.
 * @property {string[]} [defs]     The scheme definitions alone.
 * @property {Map<string, string>} [vars]  Each variable's assignment, by name.
 * @property {PartPlan[]} parts
 * @property {string} fullMusic   The full-band `<< … >>` with fixed-up staves.
 * @property {string|null} tempo
 * @property {Record<string,string>} header
 * @property {{ first: number, second: number, unit: number }|null} [swing]
 */

/**
 * The name of a part's extra staff. A pair's extracts take the players'
 * numbers ("Trumpets 1 & 2 in Bb" → "Trumpet 1 in Bb", "Trumpet 2 in Bb");
 * any other staff is "<part> (staff n)".
 *
 * @param {string} base  The part's name.
 * @param {number} nth   The staff's place in the part (2 = second).
 * @param {Array<{ extract: boolean }>} extras  The part's staves after the first.
 */
export function extraStaffName(base, nth, extras) {
  const pair = String(base).match(/^(.*?)(s?)\s+1\s*(?:&|and|\+|,)\s*2\b(.*)$/i);
  if (pair && extras.length === 2 && extras.every((e) => e.extract)) return `${pair[1]} ${nth - 1}${pair[3]}`.trim();
  return `${base} (staff ${nth})`;
}

/**
 * Apply the fixup rules to a musicxml2ly conversion and plan its outputs.
 *
 * @param {string} converted         musicxml2ly output (run with --absolute).
 * @param {import('./musicxml.js').PartInfo[]} parts  From the MusicXML, score order.
 * @param {{ altoHorn?: boolean, saxTrumpet?: boolean, readAs?: Array<{ from: string, partNumber: number | null, to: string, octave?: number }> }} [opts]
 *   altoHorn: add an E♭ alto horn part for each trombone part; readAs: the
 *   "read as" transpositions to make (a part of instrument `from`, for `to`;
 *   `octave`: a player's shift from the best-fitting octave); saxTrumpet: every
 *   alto sax part for trumpet. Derived parts are engraved as parts
 *   only, never in the full score or the audio.
 * @returns {SongSources}
 */
export function planSong(converted, parts, opts = {}) {
  // MuseScore escapes "&" twice in names; musicxml2ly leaves "&amp;" in the staff names.
  const fixed = leadingGrace(lyricsFix(cueNotes(flatNames(mergeRests(layoutBreaks(keyNone(splitPianoStaves(systemText(converted.replace(/&amp;/g, '&'))))))))));
  const p = parseConverted(fixed);
  if (!p.music) throw new Error('musicxml2ly output has no \\score music');

  // musicxml2ly names variables PartP<One>Voice<One> in score-part order; map
  // each variable to its source part by that order (PartPOne… → parts[0]).
  const partVarOrder = [...new Set([...p.variables.keys()].map((v) => v.replace(/Voice\w+$/, '')))];
  const partOfVar = (v) => parts[partVarOrder.indexOf(v.replace(/Voice\w+$/, ''))] ?? null;

  const variables = new Map(p.variables);
  for (const [name, text] of variables) {
    const part = partOfVar(name);
    if (part?.unpitched && !/(?:Lyrics|Chords|FiguredBass)\w*$/.test(name)) variables.set(name, drumify(text, part.drumMap, drumFamily(part.name)));
  }

  const used = new Map();
  let fullMusic = p.music;
  // A part on several staves (splitPianoStaves): the first is the part; the
  // rest are named after it, and a per-player extract stays out of the score.
  const stavesOfPart = new Map();
  const plans = p.staves.map((s, i) => {
    const part = s.voices.length ? partOfVar(s.voices[0]) : null;
    const drums = Boolean(part?.unpitched) || s.kind !== 'Staff';
    const nth = part ? (stavesOfPart.get(part) ?? 0) + 1 : 1;
    if (part) stavesOfPart.set(part, nth);
    const extra = nth > 1 ? (part?.extraStaves?.[nth - 2] ?? { staff: nth, extract: false }) : null;
    // The MusicXML part name keeps accidentals ("Clarinet in Bb") that
    // musicxml2ly's staff label drops ("Clarinet in B"), so it wins.
    const base = part?.name || s.name || `Part ${i + 1}`;
    const name = extra ? extraStaffName(base, nth, part?.extraStaves ?? []) : base;
    let staff = drums ? drumStaff(s.text, { oneLine: part?.staffLines === 1 || s.kind === 'RhythmicStaff' }) : setMidiSound(s.text, name);
    staff = setInstrumentName(staff, name);
    fullMusic = fullMusic.replace(s.text, extra?.extract ? '' : staff);
    let slug = partSlug(name, i);
    const n = (used.get(slug) ?? 0) + 1;
    used.set(slug, n);
    if (n > 1) slug = `${slug}-${n}`;
    return { name, slug, staff, drums, ...(extra?.extract ? { partOnly: true } : {}), ...(NOT_IN_BAND.test(name) ? { scoreOnly: true } : {}) };
  });

  // Parts derived from others (derive.js): alto horn from trombone, when the
  // master has no horn part; trumpet transpositions of the alto sax parts.
  const derived = [];
  const derive = (isSource, voiceFn, naming, midi, extra) => {
    for (const [i, plan] of plans.entries()) {
      const voices = p.staves[i].voices;
      if (plan.drums || !voices.length || !isSource(plan.name)) continue;
      let staff = plan.staff;
      const moved = [];
      let outOfRange = 0;
      for (const v of voices) {
        const d = voiceFn(v, variables.get(v) ?? '');
        variables.set(d.name, d.text);
        staff = staff.replace(new RegExp(`\\\\${v}(?![A-Za-z])`, 'g'), `\\${d.name}`);
        moved.push(...d.moved);
        outOfRange += d.outOfRange;
      }
      const { name, slug: base } = naming(plan);
      let slug = base;
      const n = (used.get(slug) ?? 0) + 1;
      used.set(slug, n);
      if (n > 1) slug = `${slug}-${n}`;
      staff = setInstrumentName(setMidiSound(staff, midi), name);
      derived.push({ name, slug, staff, drums: false, derivedFrom: plan.name, moved, outOfRange, ...extra(plan) });
    }
  };
  const hasHorn = plans.some((pl) => !pl.drums && detectInstrument(translatePartName(pl.name))?.slug === 'alto-horn');
  if (opts.altoHorn && !hasHorn) {
    derive(isTromboneSource, hornVoice, (plan) => {
      const num = plan.name.match(/(\d+)/)?.[1];
      return { name: hornName(plan.name), slug: `alto-horn-eflat-from-trombone${num ? `-part${num}` : ''}` };
    }, 'french horn', () => ({}));
  }
  // "Read as" transpositions (derive.js): a part rewritten for another
  // instrument, each made when a player asks for it. `saxTrumpet` asks for
  // every alto sax part for trumpet.
  const instrumentOf = (plan) => detectInstrument(translatePartName(plan.name))?.slug ?? null;
  const numberOf = (plan) => detectPartNumbers(translatePartName(plan.name))[0] ?? null;
  const wanted = [...(opts.readAs ?? [])];
  if (opts.saxTrumpet) {
    for (const plan of plans) if (!plan.drums && instrumentOf(plan) === 'alto-sax') wanted.push({ from: 'alto-sax', partNumber: numberOf(plan), to: 'trumpet' });
  }
  const made = new Set();
  for (const want of wanted) {
    if (!READ_AS[want.to] || want.to === want.from) continue;
    const ofInstrument = [...plans.entries()].filter(([i, pl]) => !pl.drums && p.staves[i].voices.length && instrumentOf(pl) === want.from);
    // A request without a part number means the instrument's only part, else its unnumbered one.
    const sources = ofInstrument.filter(([, pl]) => numberOf(pl) === (want.partNumber ?? null) || (want.partNumber == null && ofInstrument.length === 1));
    for (const [i, plan] of sources) {
      const id = `${i}:${want.to}`;
      if (made.has(id)) continue;
      made.add(id);
      const voices = p.staves[i].voices;
      const texts = voices.map((v) => variables.get(v) ?? '');
      const source = soundingPitch(texts.join('\n'));
      const target = READ_AS[want.to];
      const interval = pitchMidi(source) - pitchMidi(target.pitch);
      const shift = Number.isInteger(want.octave) ? want.octave : 0;
      const octave = pickOctave(texts.map((x) => x.slice(x.indexOf('{'))), interval, target.range) + shift;
      const prefix = `For${want.to.replace(/(^|-)([a-z])/g, (_, _d, c) => c.toUpperCase())}`;
      let staff = plan.staff;
      const moved = [];
      let outOfRange = 0;
      for (const [k, v] of voices.entries()) {
        // An octave the player chose is kept for the whole part; otherwise each phrase may move to stay in range.
        const d = readAsVoice(prefix, v, texts[k], { to: want.to, source, octave, fit: !shift });
        variables.set(d.name, d.text);
        staff = staff.replace(new RegExp(`\\\\${v}(?![A-Za-z])`, 'g'), `\\${d.name}`);
        moved.push(...d.moved);
        outOfRange += d.outOfRange;
      }
      const key = DEFAULT_KEY_BY_SLUG[want.to];
      const keyLabel = { bflat: ' B♭', eflat: ' E♭', f: ' F' }[key] ?? '';
      const name = `${String(plan.name).trim()} for ${instrumentLabel(want.to) ?? want.to}${keyLabel}`;
      let slug = `${plan.slug}-for-${want.to}${key ? `-${key}` : ''}`;
      const n = (used.get(slug) ?? 0) + 1;
      used.set(slug, n);
      if (n > 1) slug = `${slug}-${n}`;
      staff = setInstrumentName(setMidiSound(staff, (instrumentLabel(want.to) ?? want.to).toLowerCase()), name);
      derived.push({
        name, slug, staff, drums: false, derivedFrom: plan.name, moved, outOfRange,
        transposition: { from: want.from, to: want.to, partNumber: numberOf(plan), ...(shift ? { octave: shift } : {}) },
      });
    }
  }

  const music = [...p.schemeDefs, ...variables.values()].join('\n\n');
  return { music, defs: p.schemeDefs, vars: variables, parts: [...plans, ...derived], fullMusic, tempo: p.tempo, header: headerFields(p.header) };
}

/** Staff size for a full score of `n` staves on Letter. */
export function scoreStaffSize(n) {
  return Math.max(11, Math.min(18, Math.round(20 - 0.75 * n)));
}

function headerBlock(title, fields, extra = {}) {
  const lines = [`  title = ${lyString(title)}`];
  for (const [k, v] of Object.entries({ ...fields, ...extra })) lines.push(`  ${k} = ${lyString(v)}`);
  lines.push('  tagline = ##f');
  return `\\header {\n${lines.join('\n')}\n}`;
}

/**
 * @param {number} staffSize
 * @param {string} [music]  The music the file holds: a multi-song score (sections.js) needs its song marks defined.
 * @param {'letter'|'lyre'} [kind]
 */
function preamble(staffSize, music = '', kind = 'letter') {
  const songs = /\\mbbbSong/.test(music) ? `\n${sectionDefs(kind)}` : '';
  return `\\version "${LILYPOND_VERSION}"\n\\include "articulate.ly"\n#(set-global-staff-size ${staffSize})\n${CUE_LAYOUT_DEF}${songs}`;
}

/**
 * The full score (conductor) on Letter.
 *
 * @param {SongSources} src
 * @param {string} title
 */
export function fullScoreLy(src, title) {
  const size = scoreStaffSize(src.parts.length);
  return [
    preamble(size, src.music, 'score'),
    headerBlock(title, src.header),
    `\\paper {\n  ${[...LY_FORMATS.letter.paper, ...NO_TITLES].join('\n  ')}\n}`,
    src.music,
    `\\score {\n  ${src.fullMusic}\n  \\layout {${spacingFor(src.music)}\n    \\context { \\Staff \\RemoveEmptyStaves }\n    \\context { \\DrumStaff \\RemoveEmptyStaves }\n  }\n}`,
  ].join('\n\n');
}

/**
 * Horizontal spacing. LilyPond spaces every note relative to the music's most
 * common shortest note, so a song full of 16ths spreads its plain eighth-note
 * bars over whole lines (Hell's opening ran 3 bars a line, 3 pages long). For
 * music with 16ths or shorter, eighths are taken as the base instead: about
 * the bars per line of a hand-engraved part. Slower music keeps LilyPond's own,
 * and so does the Lyre card, whose short lines would crowd.
 *
 * @param {string} music  the LilyPond music the score uses
 * @returns {string}  a \layout context line, or ''
 */
export function spacingFor(music) {
  if (!/(?:^|[\s{(~\]])(?:[a-g](?:is|es)*[',]*|r|s)(?:16|32|64)(?![0-9])/.test(music)) return '';
  return '\n    \\context { \\Score \\override SpacingSpanner.common-shortest-duration = #(ly:make-moment 1/8) }';
}

/**
 * One part in one print format. Multi-measure rests are compressed and the
 * staff's instrument label is hidden (the header names the part).
 *
 * @param {SongSources} src
 * @param {PartPlan} part
 * @param {string} title
 * @param {keyof typeof LY_FORMATS} format
 * @param {number} [staffSize]  staff height in points (a rung of the format's `ladder`)
 */
export function partLy(src, part, title, format, staffSize = LY_FORMATS[format].staffSize) {
  const fmt = LY_FORMATS[format];
  // The band's tempo and rehearsal marks, from whichever staff MuseScore wrote them on.
  const marks = src.vars ? marksFor(src.vars, part.staff) : { defs: [], voices: [] };
  const music = [musicFor(src, part.staff), ...(marks.defs.length ? [MARKS_ONLY_DEF] : []), ...marks.defs].join('\n\n');
  const staff = marks.voices.length ? `<<\n    ${part.staff}\n    ${marks.voices.join('\n    ')}\n  >>` : part.staff;
  return [
    preamble(staffSize, music, format === 'lyre' ? 'lyre' : 'letter'),
    headerBlock(title, fmt.compactTitle ? {} : src.header, { instrument: part.name }),
    `\\paper {\n  ${[...fmt.paper, ...NO_TITLES].join('\n  ')}\n}`,
    music,
    // Multi-bar rests always as the modern thick bar with a number (LilyPond
    // otherwise draws old "church rest" blocks for up to 10 bars); text over
    // one starts at its left edge, beside its rehearsal mark, as engravers set it
    // (centred, a long text over a short rest spills over the rest before it).
    `\\score {\n  \\compressMMRests ${staff}\n  \\layout {\n    indent = 0${format === 'letter' ? spacingFor(music) : ''}\n    \\context { \\Staff \\override InstrumentName.stencil = ##f \\override MultiMeasureRest.expand-limit = #1 \\override MultiMeasureRestText.self-alignment-X = #LEFT \\override MultiMeasureRestText.parent-alignment-X = #LEFT }\n    \\context { \\DrumStaff \\override InstrumentName.stencil = ##f \\override MultiMeasureRest.expand-limit = #1 \\override MultiMeasureRestText.self-alignment-X = #LEFT \\override MultiMeasureRestText.parent-alignment-X = #LEFT }\n  }\n}`,
  ].join('\n\n');
}

/**
 * The shared music a staff needs: the scheme definitions and only the
 * variables it uses, so a part's source (and so its build-cache key) changes
 * only when its own music does.
 *
 * @param {SongSources} src
 * @param {string} staff
 */
export function musicFor(src, staff) {
  if (!src.vars) return src.music;
  const used = [...src.vars].filter(([name]) => new RegExp(`\\\\${name}(?![A-Za-z])`).test(staff)).map(([, text]) => text);
  return [...(src.defs ?? []), ...used].join('\n\n');
}

/**
 * The whole band for MIDI: repeats unfolded, articulations played, and one MIDI
 * channel per instrument (so more than 15 staves don't wrap channels).
 *
 * @param {SongSources} src
 */
export function midiLy(src) {
  // Swing (e.g. 5:3 eighths) is applied to the unfolded music before
  // articulation, so the band MP3 swings like MuseScore's playback.
  const swing = src.swing ? `\\applySwing ${src.swing.unit} #'(${src.swing.first} ${src.swing.second}) ` : '';
  return [
    `\\version "${LILYPOND_VERSION}"\n\\include "articulate.ly"${src.swing ? '\n\\include "swing.ly"' : ''}\n${CUE_MIDI_DEF}${/\\mbbbSong/.test(src.music) ? `\n${sectionDefs('midi')}` : ''}`,
    src.music,
    `\\score {\n  \\articulate ${swing}\\unfoldRepeats ${src.fullMusic}\n  \\midi {\n    ${src.tempo ?? ''}\n    \\context { \\Score midiChannelMapping = #'instrument }\n  }\n}`,
  ].join('\n\n');
}

/**
 * A staff's label from its instrumentName: a plain string, or the markup
 * flatNames writes ("Trumpet in B" \smaller \flat → "Trumpet in Bb").
 *
 * @param {string} staffText
 * @returns {string}
 */
export function staffLabel(staffText) {
  const plain = /instrumentName\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(staffText);
  if (plain) return plain[1];
  // flatNames/nameMarkup write \markup { \concat { "Trumpet in B" \smaller \flat } }.
  const markup = /instrumentName\s*=\s*\\markup\s*\{((?:[^{}]|\{[^{}]*\})*)\}/.exec(staffText);
  if (!markup) return '';
  return markup[1]
    .replace(/\\(?:smaller\s*)?\\?flat\b/g, '"b"')
    .replace(/\\(?:smaller\s*)?\\?sharp\b/g, '"#"')
    .match(/"((?:[^"\\]|\\.)*)"/g)
    ?.map((q) => JSON.parse(q))
    .join('') ?? '';
}

/**
 * A MIDI score made from a stored full-score LilyPond master (fullScoreLy's
 * output): its music, every pitched staff given its instrument sound, the
 * cue notes silent, and the given swing and fallback tempo.
 *
 * @param {string} scoreLy
 * @param {{ swing?: { first: number, second: number, unit: number }|null, tempo?: number|null }} [opts]
 * @returns {{ source: string, tracks: string[], hasTempo: boolean }}
 */
export function midiFromScoreLy(scoreLy, opts = {}) {
  const p = parseConverted(scoreLy);
  if (!p.music) throw new Error('The stored LilyPond master has no \\score music');
  let fullMusic = p.music;
  const tracks = [];
  for (const st of p.staves) {
    const name = staffLabel(st.text) || st.name || '';
    tracks.push(name);
    if (st.kind === 'Staff') fullMusic = fullMusic.replace(st.text, setMidiSound(st.text, name));
  }
  // The layout's cue definition would make cue notes sound; midiLy brings the silent one.
  const music = [...p.schemeDefs.filter((d) => !/^\s*mbbbCue\s*=/.test(d)), ...p.variables.values()].join('\n\n');
  const hasTempo = /\\tempo\b/.test(music);
  const tempo = !hasTempo && opts.tempo ? `\\tempo 4 = ${Math.round(opts.tempo)}` : null;
  return { source: midiLy({ music, fullMusic, tempo, swing: opts.swing ?? null }), tracks, hasTempo };
}
