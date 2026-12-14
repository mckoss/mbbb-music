// Deterministic corrections applied to musicxml2ly output (PLAN.md "fixup
// rules"). Each rule is a pure text transform so it can be unit-tested on a
// tiny synthetic snippet and re-applied on every conversion.
//
//   1. keyNone       — drop `\key c \none`, which musicxml2ly writes on
//                      percussion staves and LilyPond rejects outright.
//   2. drumify       — rewrite a percussion voice into `\drummode` with General
//                      MIDI drum names, so it prints on a drum staff and plays
//                      on the MIDI drum channel (musicxml2ly leaves drums as
//                      plain pitches, which play silent or as pitched notes).
//   3. drumStaff     — turn the staff holding a percussion voice into a
//                      DrumStaff (one-line when the source says so).
//   4. flatNames     — instrument names with "♭"/"♯" render as markup
//                      accidentals (the default text font has no ♭ glyph).
//   5. layoutBreaks  — drop the line/page breaks copied from MuseScore's
//                      full-score layout; they force one system per page in a
//                      single part. LilyPond lays out each output itself.
//   6. mergeRests    — join back-to-back whole-bar rests (R1*2 | R1*3 → R1*5)
//                      that musicxml2ly split at MuseScore's page breaks, so a
//                      part prints one "9" rest instead of "2 · 3 · 4".
//   7. cueNotes      — cue notes (tagged with musicxml.CUE_COLOR before
//                      conversion) become `\mbbbCue <note>`: small in scores
//                      and parts, silent in the MIDI (see generate.js).
//   9. systemText    — the score's system text ("accel.", tagged by
//                      musicxml.systemWords and converted as a boxed mark)
//                      becomes `\tempo \markup …`: tempo text, so every part
//                      prints it (system-marks.js) and no box is drawn.
//   8. leadingGrace  — when a voice opens with a grace note, every other voice
//                      gets a silent grace skip before its first note, so the
//                      clef and time signature don't print twice.

import { matchClose, musicVariables } from './lyparse.js';

/**
 * Rule 7. musicxml2ly writes the cue tag as a notehead-colour override before
 * the note, possibly wrapped across lines and possibly followed by a stem
 * direction. `\mbbbCue` is a music function of the next music expression, so it
 * goes after any stem command, directly before the note, rest or chord.
 */
export function cueNotes(ly) {
  const n = String.raw`0\.046875`;
  const tag = new RegExp(
    String.raw`\\once\s+\\override\s+NoteHead\.color\s*=\s*#\(\s*rgb-color\s+${n}\s+${n}\s+${n}\s*\)` +
      String.raw`((?:\s*\\stem(?:Up|Down|Neutral)\b)*)\s*`,
    'g',
  );
  return ly.replace(tag, (_, stems) => `${stems.trim() ? `${stems.trim()} ` : ''}\\mbbbCue `);
}

/** Printed cue notes: the whole note event (head, stem, flag, dots) small. */
export const CUE_LAYOUT_DEF = String.raw`mbbbCue = #(define-music-function (m) (ly:music?) #{ \once \set fontSize = #-4 #m #})`;

/** Played music: a cue note is replaced by a silent skip of the same length. */
export const CUE_MIDI_DEF = String.raw`mbbbCue = #(define-music-function (m) (ly:music?) (skip-of-length m))`;

/** Rule 1. */
export function keyNone(ly) {
  return ly.replace(/\\key\s+[a-g](?:is|es)*\s*\\none\b/g, '');
}

/**
 * A part written on several staves comes out of musicxml2ly as one
 * `\new PianoStaff` holding `\context Staff = "1" << … >>`, "2", …; the
 * generator only knows single staves. Each inner staff becomes a `\new Staff`
 * of its own under the part's name and sound; planSong names the extra ones.
 *
 * @param {string} ly
 * @returns {string}
 */
export function splitPianoStaves(ly) {
  let out = '';
  let rest = ly;
  for (;;) {
    const m = /\\new\s+(?:PianoStaff|GrandStaff)\b/.exec(rest);
    if (!m) break;
    const open = rest.indexOf('<<', m.index);
    const end = open < 0 ? -1 : matchClose(rest, open, '<<', '>>');
    if (end < 0) break;
    const body = rest.slice(open + 2, end - 2);
    const sets = [...body.matchAll(/\\set\s+(?:PianoStaff|GrandStaff)\.(\w+)\s*=\s*("(?:[^"\\]|\\.)*")/g)].map((s) => `\\set Staff.${s[1]} = ${s[2]}`);
    const staves = [];
    let i = 0;
    for (;;) {
      const s = /\\context\s+Staff\s*=\s*"[^"]*"\s*<</.exec(body.slice(i));
      if (!s) break;
      const sOpen = i + s.index + s[0].length - 2;
      const sEnd = matchClose(body, sOpen, '<<', '>>');
      if (sEnd < 0) break;
      staves.push(body.slice(sOpen, sEnd));
      i = sEnd;
    }
    out += rest.slice(0, m.index);
    out += staves.length
      ? staves.map((s) => `\\new Staff\n<<\n${sets.join('\n')}\n\\context Staff ${s}\n>>`).join('\n')
      : rest.slice(m.index, end);
    rest = rest.slice(end);
  }
  return out + rest;
}

/** Rule 5. */
export function layoutBreaks(ly) {
  return ly.replace(/\\(?:pageBreak|break|noPageBreak|noBreak)\b/g, '');
}

/**
 * Rule 6: merge consecutive whole-bar rests of the same bar length. Only bar
 * checks, `% n` bar-number comments and whitespace may sit between them, so a
 * rehearsal mark, tempo, time or key change, or barline keeps them apart.
 */
/**
 * System text that `musicxml.systemWords` tagged: musicxml2ly converted it to
 * `\mark \markup { \box { MBBBSYSi accel. } }`; print it as tempo text
 * instead ("i": italic, "b": bold, "p": plain), with no box.
 *
 * @param {string} ly
 * @returns {string}
 */
export function systemText(ly) {
  const styles = { i: '\\normal-text \\italic', b: '', p: '\\normal-text' };
  return ly.replace(/\\mark\s+\\markup\s*\{\s*\\box\s*\{\s*MBBBSYS([ibp])\s+([\s\S]*?)\s*\}\s*\}/g, (_, style, text) => `\\tempo \\markup { ${styles[style]} { ${text} } }`.replace(/\{\s+\{/, '{ {'));
}

export function mergeRests(ly) {
  // Between two rests: any mix of whitespace, bar checks and % comments.
  const re = /R(\d+\.*)(?:\*(\d+))?(?![\d.\/])((?:\s|\||%[^\n]*)*)R\1(?:\*(\d+))?(?![\d.*\/])/;
  let out = ly;
  for (let guard = 0; guard < 10000; guard++) {
    // The bar checks between the two rests fall inside the merged span.
    const next = out.replace(re, (_, dur, a, _gap, b) => `R${dur}*${Number(a ?? 1) + Number(b ?? 1)}`);
    if (next === out) break;
    out = next;
  }
  return out;
}

// General MIDI percussion note → LilyPond drum pitch name (drumpitch-init.ly).
export const GM_DRUM_NAMES = {
  35: 'acousticbassdrum', 36: 'bassdrum', 37: 'sidestick', 38: 'acousticsnare',
  39: 'handclap', 40: 'electricsnare', 41: 'lowfloortom', 42: 'closedhihat',
  43: 'highfloortom', 44: 'pedalhihat', 45: 'lowtom', 46: 'openhihat',
  47: 'lowmidtom', 48: 'himidtom', 49: 'crashcymbal', 50: 'hightom',
  51: 'ridecymbal', 52: 'chinesecymbal', 53: 'ridebell', 54: 'tambourine',
  55: 'splashcymbal', 56: 'cowbell', 57: 'crashcymbalb', 58: 'vibraslap',
  59: 'ridecymbalb', 60: 'hibongo', 61: 'lobongo', 62: 'mutehiconga',
  63: 'openhiconga', 64: 'loconga', 65: 'hitimbale', 66: 'lotimbale',
  67: 'hiagogo', 68: 'loagogo', 69: 'cabasa', 70: 'maracas',
  71: 'shortwhistle', 72: 'longwhistle', 73: 'shortguiro', 74: 'longguiro',
  75: 'claves', 76: 'hiwoodblock', 77: 'lowoodblock', 78: 'mutecuica',
  79: 'opencuica', 80: 'mutetriangle', 81: 'opentriangle',
};

/** Drum name used when a staff position has no instrument mapping. */
const FALLBACK_DRUM = 'acousticsnare';

// Toms, high to low, for spreading a tenor-drum part's staff positions.
const TOMS = ['hightom', 'himidtom', 'lowmidtom', 'lowtom', 'highfloortom', 'lowfloortom'];

/**
 * The drum family a part's name implies. Marching-percussion drumsets (snare,
 * tenors, bass, cymbals) use MuseScore-specific note numbers outside General
 * MIDI, so for these families the sound comes from the family, not the number.
 * A drum kit (or anything unrecognized) keeps the General MIDI mapping.
 *
 * @param {string} partName
 * @returns {'snare'|'bass'|'cymbal'|'tenor'|'kit'}
 */
export function drumFamily(partName) {
  const n = String(partName || '').toLowerCase();
  if (/\bkit\b|drum\s*set|batterie/.test(n)) return 'kit';
  if (/snare|caisse claire|tamburo/.test(n)) return 'snare';
  if (/bass\s*drum|grosses?\s*caisses?|\bbd\b/.test(n)) return 'bass';
  if (/cymbal|crash|cymbale/.test(n)) return 'cymbal';
  if (/tenor|toms?\b|quad|quint/.test(n)) return 'tenor';
  return 'kit';
}

/**
 * Staff position → LilyPond drum name for one part.
 *
 * @param {Record<string, number>} drumMap   position → MIDI note (from MusicXML)
 * @param {string} family                    from {@link drumFamily}
 * @returns {(pos: string) => string}
 */
export function drumNamer(drumMap, family) {
  const posValue = (pos) => {
    const order = 'cdefgab';
    return Number(pos.slice(1)) * 7 + order.indexOf(pos[0]);
  };
  if (family === 'snare') return (pos) => (drumMap[pos] === 37 ? 'sidestick' : 'acousticsnare');
  if (family === 'bass') return () => 'bassdrum';
  if (family === 'cymbal') return () => 'crashcymbal';
  if (family === 'tenor') {
    const positions = Object.keys(drumMap).sort((a, b) => posValue(b) - posValue(a));
    return (pos) => {
      const i = positions.indexOf(pos);
      return TOMS[Math.min(i < 0 ? 0 : i, TOMS.length - 1)];
    };
  }
  return (pos) => GM_DRUM_NAMES[drumMap[pos]] ?? FALLBACK_DRUM;
}

/**
 * Absolute LilyPond pitch token → staff position key ("b4"), ignoring the
 * accidental. LilyPond's `c` is C3, `c'` middle C (C4).
 *
 * @param {string} letter
 * @param {string} marks   The run of ' and , after the pitch.
 */
function positionOf(letter, marks) {
  let octave = 3;
  for (const ch of marks) octave += ch === "'" ? 1 : -1;
  return `${letter}${octave}`;
}

/**
 * Rule 2: rewrite one music variable (`Name = { … }`, absolute pitches) as
 * `Name = \drummode { … }`, mapping each note to a drum name via `drumMap`
 * (staff position → GM note). Strings, comments, `\commands` and `\markup`
 * blocks are copied untouched; key signatures are dropped (meaningless on a
 * drum staff and they would parse as drum names).
 *
 * @param {string} varText
 * @param {Record<string, number>} drumMap
 * @param {string} [family]  Drum family ({@link drumFamily}); default 'kit'.
 * @returns {string}
 */
export function drumify(varText, drumMap, family = 'kit') {
  const open = varText.indexOf('{');
  if (open < 0) return varText;
  const name = varText.slice(0, open).replace(/=\s*(\\relative\s+\S+|\\drummode)?\s*$/, '= ');
  const body = varText.slice(open).replace(/\\key\s+[a-g](?:is|es)*\s*\\[a-z]+/g, '');
  const drumFor = drumNamer(drumMap, family);

  let out = '';
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '"') {
      let j = i + 1;
      while (j < body.length && body[j] !== '"') j += body[j] === '\\' ? 2 : 1;
      out += body.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '%') {
      const nl = body.indexOf('\n', i);
      const j = nl < 0 ? body.length : nl;
      out += body.slice(i, j);
      i = j;
      continue;
    }
    if (c === '\\') {
      const m = body.slice(i).match(/^\\[A-Za-z]+/);
      const word = m ? m[0] : '\\';
      if (word === '\\markup') {
        const bOpen = body.indexOf('{', i);
        const end = bOpen < 0 ? -1 : matchClose(body, bOpen, '{', '}');
        if (end > 0) {
          out += body.slice(i, end);
          i = end;
          continue;
        }
      }
      out += word;
      i += word.length;
      continue;
    }
    const prev = i === 0 ? ' ' : body[i - 1];
    if (/[a-g]/.test(c) && /[\s<{(\[~]/.test(prev)) {
      // A rest written at a staff position (`c''2 \rest`) has no drum name;
      // drummode only takes a plain rest.
      const rest = body.slice(i).match(/^[a-g](?:isis|eses|is|es)?[',]*(\d+\.*(?:\*\d+(?:\/\d+)?)?)?\s*\\rest(?![A-Za-z])/);
      if (rest) {
        out += `r${rest[1] ?? ''}`;
        i += rest[0].length;
        continue;
      }
      const m = body.slice(i).match(/^([a-g])(?:isis|eses|is|es)?([',]*)(?![A-Za-z])/);
      if (m) {
        out += drumFor(positionOf(m[1], m[2]));
        i += m[0].length;
        continue;
      }
    }
    out += c;
    i++;
  }
  return `${name}\\drummode ${out}`;
}

/**
 * Rule 3: make a staff expression a DrumStaff playing DrumVoices. A one-line
 * source staff (snare, bass drum) keeps one line with every note on it.
 *
 * @param {string} staffText  A `\new Staff << … >>` expression.
 * @param {{ oneLine?: boolean }} [opts]
 * @returns {string}
 */
export function drumStaff(staffText, opts = {}) {
  let t = staffText
    .replace(/\\new\s+(?:Rhythmic)?Staff\b/, '\\new DrumStaff')
    .replace(/\\context\s+(?:Rhythmic)?Staff\b/g, '\\context DrumStaff')
    .replace(/\\context\s+Voice\b/g, '\\context DrumVoice')
    .replace(/\\set\s+Staff\.midiInstrument\s*=\s*"[^"]*"/g, '')
    .replace(/\b(?:Rhythmic)?Staff\.(instrumentName|shortInstrumentName)/g, 'DrumStaff.$1');
  if (opts.oneLine && !/line-count/.test(t)) {
    t = t.replace(
      /\\new\s+DrumStaff\b(\s*\\with\s*\{)?/,
      (_, hasWith) =>
        '\\new DrumStaff \\with { \\override StaffSymbol.line-count = #1 drumStyleTable = #percussion-style' +
        (hasWith ? ' ' : ' } '),
    );
  }
  return t;
}

/**
 * A part name as LilyPond markup, with "Bb"/"B♭"/"F#" key letters printed with a
 * real accidental (the default text font has no ♭ glyph, and musicxml2ly drops
 * the accidental from MuseScore's display names altogether).
 *
 * @param {string} name
 * @returns {string}  `\markup { … }` or a plain "string" when no accidental.
 */
export function nameMarkup(name) {
  const pieces = String(name).split(/(?<=\b[A-G])(b|♭|#|♯)(?=\s|$|\d)/);
  if (pieces.length === 1) return JSON.stringify(String(name));
  const markup = pieces
    .filter(Boolean)
    .map((p) => (p === 'b' || p === '♭' ? '\\smaller \\flat' : p === '#' || p === '♯' ? '\\smaller \\sharp' : JSON.stringify(p)))
    .join(' ');
  return `\\markup { \\concat { ${markup} } }`;
}

/**
 * Set a staff expression's `instrumentName` to `name` (as {@link nameMarkup}).
 *
 * @param {string} staffText
 * @param {string} name
 */
export function setInstrumentName(staffText, name) {
  return staffText.replace(/(\.instrumentName\s*=\s*)(?:"(?:[^"\\]|\\.)*"|\\markup\s*\{[^}]*\}[^}]*\})/, (_, lhs) => lhs + nameMarkup(name));
}

/**
 * Rule 4: `instrumentName = "Clarinet in B♭"` → a markup with a real flat sign.
 *
 * @param {string} ly
 * @returns {string}
 */
export function flatNames(ly) {
  return ly.replace(/(instrumentName\s*=\s*)"([^"]*[♭♯][^"]*)"/g, (_, lhs, name) => {
    const pieces = name.split(/([♭♯])/).filter(Boolean);
    const markup = pieces
      .map((p) => (p === '♭' ? '\\smaller \\flat' : p === '♯' ? '\\smaller \\sharp' : JSON.stringify(p)))
      .join(' ');
    return `${lhs}\\markup { \\concat { ${markup} } }`;
  });
}

/**
 * Rule 6: lyrics. musicxml2ly gives every grace note a `\skip1` in the lyric
 * list, but `\lyricsto` passes grace notes by unless `includeGraceNotes` is
 * set, so every word after a grace note landed a note late. It also labels
 * each verse "1.", which prints as a stray number before the first word,
 * and a hyphen or extender just before a `\skip` would be drawn on through
 * the instrumental bars to the next sung word.
 *
 * @param {string} ly
 * @returns {string}
 */
export function lyricsFix(ly) {
  return ly
    .replace(/\\set\s+ignoreMelismata\s*=\s*##t/g, '\\set includeGraceNotes = ##t \\set ignoreMelismata = ##t')
    .replace(/\\set\s+stanza\s*=\s*"[^"]*"\s*/g, '')
    .replace(/\s+(?:--|__)(?=\s*\\skip)/g, '');
}

/**
 * Rule 8. A grace note before the first note of the piece gets its own moment
 * before the music starts. A parallel context that has nothing at that moment
 * — another staff, or a part's silent copies of the mark-holding voices
 * (system-marks.js) — then prints its clef, key and time signature at the
 * grace and again at the first beat. LilyPond's own advice is a grace in every
 * context, so each voice without one gets a silent skip as long as the longest
 * real leading grace, before its first note.
 *
 * @param {string} ly
 * @returns {string}
 */
export function leadingGrace(ly) {
  const blank = (m) => ' '.repeat(m.length);
  const voices = [];
  for (const [name, text] of musicVariables(ly)) {
    if (/^\s*[A-Za-z]+\s*=\s*\\(?:lyric|chord|figure)mode/.test(text)) continue;
    // Blank out what is not music, keeping every index where it was.
    let music = text.replace(/"(?:[^"\\]|\\.)*"/g, blank).replace(/%\s*\d+\b/g, blank).replace(/%[^\n]*/g, blank);
    for (let i = music.indexOf('\\markup'); i >= 0; i = music.indexOf('\\markup', i + 1)) {
      const open = music.indexOf('{', i);
      const end = open < 0 ? -1 : matchClose(music, open, '{', '}');
      if (end > 0) music = music.slice(0, i) + blank(music.slice(i, end + 1)) + music.slice(end + 1);
    }
    music = music
      .replace(/\\(?:key|transposition|relative)\s+[a-g](?:is|es)*[',]*/g, blank)
      .replace(/\\(?!grace|acciaccatura|appoggiatura)[A-Za-z]+/g, blank)
      .replace(/#[^\s{}]+/g, blank);
    const grace = music.match(/\\(?:grace|acciaccatura|appoggiatura)\b/);
    const note = music.match(/(?<![A-Za-z'",<\\])(?:<(?!<)|[sSrR](?=\d)|[a-g](?:is|es|isis|eses)?[',]*[!?]?(?=[\d\s|\\]))/);
    if (!note && !grace) continue;
    if (grace && (!note || grace.index < note.index)) {
      // The grace's length: the notes of its group (or its one note).
      const after = music.slice(grace.index + grace[0].length);
      const open = after.match(/^\s*\{/);
      const group = open ? after.slice(open[0].length, matchClose(after, open[0].length - 1, '{', '}')) : after.match(/^\s*\S+/)?.[0] ?? '';
      let len = [0, 1];
      let last = [1, 4];
      for (const d of group.matchAll(/(?<![A-Za-z\d])(?:[a-g](?:is|es|isis|eses)?[',]*|[rs]|<[^<>]*>)(\d+)?(\.*)/g)) {
        if (d[1]) {
          let n = 1;
          let den = Number(d[1]);
          for (let k = 0; k < d[2].length; k++) { n = n * 2 + 1; den *= 2; }
          last = [n, den];
        }
        len = [len[0] * last[1] + last[0] * len[1], len[1] * last[1]];
      }
      voices.push({ name, text, at: -1, len });
    } else {
      // Where the skip goes: before the first note and any stem or cue command right before it.
      let at = note.index;
      const lead = text.slice(0, at).match(/(?:\\(?:stemUp|stemDown|stemNeutral|mbbbCue)\s+)+$/);
      if (lead) at -= lead[0].length;
      voices.push({ name, text, at, len: null });
    }
  }
  const graced = voices.filter((v) => v.len);
  if (!graced.length) return ly;
  const longest = graced.reduce((a, v) => (v.len[0] * a[1] > a[0] * v.len[1] ? v.len : a), [0, 1]);
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const g = gcd(longest[0], longest[1]) || 1;
  const [n, d] = [longest[0] / g, longest[1] / g];
  const pow2 = (x) => x > 0 && (x & (x - 1)) === 0;
  const skip = n === 1 && pow2(d) ? `s${d}` : n === 3 && pow2(d) && d >= 2 ? `s${d / 2}.` : `s1*${n}/${d}`;
  let out = ly;
  for (const v of voices) {
    if (v.len) continue;
    const fixed = `${v.text.slice(0, v.at)}\\grace { ${skip} } ${v.text.slice(v.at)}`;
    out = out.replace(v.text, fixed);
  }
  return out;
}
