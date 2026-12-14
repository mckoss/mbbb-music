// Tempo and rehearsal marks belong to the whole band, but MuseScore writes them
// into the MusicXML on one staff only (usually the top one), so musicxml2ly puts
// each `\tempo` / `\mark` in that one instrument's music. The full score shows
// them; every other part would lose them.
//
// Each part therefore engraves, beside its own staff, a silent copy of every
// voice that holds a mark the part lacks, in a `Devnull` context: its notes
// print nothing, but a tempo or rehearsal mark is a score-wide event and
// prints over the part. Marks the part already has (its own music, or a copy
// of the voice in a derived part) are left out of the copies, and a mark two
// voices both carry is kept once.
//
// The copy is reduced to its marks before it plays (`\mbbbMarksOnly`,
// MARKS_ONLY_DEF): everything between two marks becomes one skip of the same
// length. The notes of the copy would otherwise put a moment in every bar, and
// LilyPond only compresses a multi-bar rest (R1*8 → one bar with an 8 over it)
// while nothing else happens during it, so an eight-bar rest in a part printed
// as eight bars of whole rests whenever another instrument played. A mark
// inside the rest still splits it, so the mark prints over the right bar.

import { matchClose } from './lyparse.js';

/**
 * `\mbbbMarksOnly music`: the music's tempo and rehearsal marks, with one
 * skip of the right length between each pair (repeats, their alternatives and
 * grace notes keep their shape, so bar positions and the leading-grace
 * synchronisation stay right). Defined in every part that has mark copies.
 */
export const MARKS_ONLY_DEF = String.raw`mbbbMarksOnly = #(define-music-function (music) (ly:music?)
  (let ((mark-names '(MarkEvent RehearsalMarkEvent AdHocMarkEvent TempoChangeEvent TextMarkEvent SectionLabelEvent CodaMarkEvent SegnoMarkEvent FineEvent))
        (repeat-names '(VoltaRepeatedMusic UnfoldedRepeatedMusic PercentRepeatedMusic TremoloRepeatedMusic)))
    (define (name-of m) (ly:music-property m 'name))
    (define (children m)
      (let ((e (ly:music-property m 'element)) (es (ly:music-property m 'elements '())))
        (if (ly:music? e) (cons e es) es)))
    (define (keep? m)
      (or (memq (name-of m) mark-names) (memq (name-of m) repeat-names)
          (eq? (name-of m) 'GraceMusic) (any keep? (children m))))
    (define (skip-of len)
      (and (ly:moment<? ZERO-MOMENT len) (make-music 'SkipEvent 'duration (make-duration-of-length len))))
    (define (coalesce lst)
      (let loop ((rest lst) (acc '()) (run #f))
        (cond ((null? rest) (reverse (if run (cons run acc) acc)))
              ((not (car rest)) (loop (cdr rest) acc run))
              ((eq? (name-of (car rest)) 'SkipEvent)
               (loop (cdr rest) acc
                     (if run (skip-of (ly:moment-add (ly:music-length run) (ly:music-length (car rest)))) (car rest))))
              (else (loop (cdr rest) (cons (car rest) (if run (cons run acc) acc)) #f)))))
    (define (empty) (make-music 'SequentialMusic 'elements '()))
    (define (strip-inside! m)
      (let ((e (ly:music-property m 'element)) (es (ly:music-property m 'elements '())))
        (if (ly:music? e) (ly:music-set-property! m 'element (or (strip e) (empty))))
        (if (pair? es)
            (ly:music-set-property! m 'elements
              (if (memq (name-of m) repeat-names) (map strip-inside! es) (coalesce (map strip es)))))
        m))
    (define (strip m)
      (cond ((memq (name-of m) mark-names) m)
            ((not (keep? m)) (skip-of (ly:music-length m)))
            ((eq? (name-of m) 'GraceMusic)
             (let ((s (skip-of (ly:music-length (ly:music-property m 'element)))))
               (and s (make-music 'GraceMusic 'element s))))
            (else (strip-inside! m))))
    (or (strip music) (empty))))`;

/** Where a `\markup { … }`, `"string"` or plain token argument starting at `i` ends. */
function argEnd(text, i) {
  const rest = text.slice(i);
  const ws = rest.match(/^\s*/)[0].length;
  const at = i + ws;
  if (text.startsWith('\\markup', at)) {
    const open = text.indexOf('{', at);
    const end = open < 0 ? -1 : matchClose(text, open, '{', '}');
    return end < 0 ? at + 7 : end;
  }
  const s = text.slice(at).match(/^"(?:[^"\\]|\\.)*"/);
  if (s) return at + s[0].length;
  const tok = text.slice(at).match(/^(?:\\default|#[^\s{}]+|\d+)/);
  return tok ? at + tok[0].length : i;
}

/**
 * The tempo and rehearsal marks in a variable's music, each with the bar it
 * falls in (the last "% N" bar mark before it) and a key for telling copies apart.
 *
 * @param {string} text
 * @returns {Array<{ start: number, end: number, key: string }>}
 */
export function findMarks(text) {
  const out = [];
  for (const m of text.matchAll(/\\(tempo|mark)(?![A-Za-z])/g)) {
    let end = m.index + m[0].length;
    if (m[1] === 'tempo') {
      if (/^\s*(?:"|\\markup)/.test(text.slice(end))) end = argEnd(text, end);
      const metro = text.slice(end).match(/^\s*\d+\.*\s*=\s*\d+(?:\s*-\s*\d+)?/);
      if (metro) end += metro[0].length;
    } else {
      end = argEnd(text, end);
    }
    const bar = [...text.slice(0, m.index).matchAll(/%\s*(\d+)[ \t]*\n/g)].pop()?.[1] ?? '0';
    out.push({ start: m.index, end, key: `${bar}|${text.slice(m.index, end).replace(/\s+/g, ' ')}` });
  }
  return out;
}

/** Names of the variables a staff uses, following references between variables. */
function usedVars(vars, staff) {
  const used = new Set();
  const todo = [staff];
  while (todo.length) {
    const text = /** @type {string} */ (todo.pop());
    for (const [name, body] of vars) {
      if (used.has(name) || !new RegExp(`\\\\${name}(?![A-Za-z])`).test(text)) continue;
      used.add(name);
      todo.push(body);
    }
  }
  return used;
}

/**
 * The silent copies a part needs to show the band's tempo and rehearsal marks.
 *
 * @param {Map<string, string>} vars  Every variable's assignment ("Name = …"), by name.
 * @param {string} staff  The part's staff.
 * @returns {{ defs: string[], voices: string[] }}  `defs`: the copies' assignments;
 *   `voices`: one `\new Devnull \mbbbMarksOnly \Name` per copy, to set beside
 *   the staff (with MARKS_ONLY_DEF defined).
 */
export function marksFor(vars, staff) {
  const used = usedVars(vars, staff);
  const seen = new Set();
  for (const name of used) for (const m of findMarks(vars.get(name) ?? '')) seen.add(m.key);
  const defs = [];
  const voices = [];
  for (const [name, body] of vars) {
    if (used.has(name) || /^\s*[A-Za-z]+\s*=\s*\\lyricmode/.test(body)) continue;
    const marks = findMarks(body);
    const keep = marks.filter((m) => !seen.has(m.key));
    if (!keep.length) continue;
    for (const m of keep) seen.add(m.key);
    // Drop the marks this part already has, and the song titles: the part's own music prints those.
    let text = body;
    for (const m of [...marks].reverse()) if (!keep.includes(m)) text = text.slice(0, m.start) + text.slice(m.end);
    text = text
      .replace(/\\mbbbSongFirst\s+"(?:[^"\\]|\\.)*"/g, '')
      .replace(/\\mbbbSong\s+"(?:[^"\\]|\\.)*"/g, '\\mbbbSongQuiet');
    const copy = `Marks${name}`;
    defs.push(text.replace(new RegExp(`^(\\s*)${name}(\\s*=)`), `$1${copy}$2`));
    voices.push(`\\new Devnull \\mbbbMarksOnly \\${copy}`);
  }
  return { defs, voices };
}
