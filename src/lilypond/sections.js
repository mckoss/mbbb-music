// A master that holds several songs one after another (a set of carols, a
// medley book): each song ends with a final barline and the next begins with
// its own time signature, often a pickup bar and bar numbers that start again.
//
// musicxml2ly keys bars by their printed number and has no pickup except at
// the very start, so such a score converts badly (lost bar lines, every bar
// check off). Here the songs are found in the MusicXML, the bars renumbered
// straight through, and — after conversion — each song's start is marked in
// the LilyPond music with `\mbbbSong "Title"` (generate.js defines it: a new
// line on Letter, a new page on a Lyre card, its title over it, bar 1 again)
// and a `\partial` for its pickup.

import { musicVariables } from './lyparse.js';

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** A measure's length in divisions: the furthest point its notes reach. */
function measureLength(m) {
  let at = 0;
  let end = 0;
  for (const e of m.matchAll(/<(note|backup|forward)\b[^>]*>((?:(?!<\/\1>)[\s\S])*)<\/\1>/g)) {
    const d = Number(e[2].match(/<duration>\s*(\d+)/)?.[1] ?? 0);
    if (e[1] === 'backup') at -= d;
    else if (e[1] === 'forward') at += d;
    else if (!/<chord\s*\/>/.test(e[2]) && !/<grace\b/.test(e[2])) at += d;
    end = Math.max(end, at);
  }
  return end;
}

const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const frac = (n, d) => {
  const g = gcd(Math.abs(n), Math.abs(d)) || 1;
  return [n / g, d / g];
};

/**
 * @typedef {Object} SongSection
 * @property {number} measure     The bar it starts at, counting the whole file from 1.
 * @property {string|null} title  Its title, when the score prints one.
 * @property {string|null} partial  LilyPond length of its pickup bar ("1*1/4"), or null.
 */

/**
 * Find the songs in a multi-song score and renumber its bars straight through.
 * A song starts where the bar before ends with a final (light-heavy) barline
 * and the bar itself restates the time signature. A score with one song comes
 * back untouched, with no sections.
 *
 * @param {string} xml  score-partwise MusicXML
 * @returns {{ xml: string, sections: SongSection[], short: Array<{ measure: number, pad: [number, number] }>, bars: Array<[number, number]> }}
 *   `short`: every bar (after the first) shorter than its time signature — a
 *   pickup, or a bar a repeat sign splits — with the length it lacks.
 *   `bars`: every bar's full length (its time signature), as a fraction of a whole note.
 */
export function songSections(xml) {
  const first = xml.match(/<part\s+id="[^"]+"[^>]*>([\s\S]*?)<\/part>/)?.[1];
  if (!first) return { xml, sections: [], short: [], bars: [] };
  const measures = [...first.matchAll(/<measure\b[^>]*>[\s\S]*?<\/measure>/g)].map((m) => m[0]);
  let divisions = 1;
  let beats = 4;
  let beatType = 4;
  const starts = [];
  const short = [];
  const bars = [];
  let prevFinal = false;
  measures.forEach((m, i) => {
    divisions = Number(m.match(/<divisions>\s*(\d+)/)?.[1] ?? divisions);
    const time = m.match(/<time\b[^>]*>\s*<beats>\s*(\d+)\s*<\/beats>\s*<beat-type>\s*(\d+)/);
    if (time) [beats, beatType] = [Number(time[1]), Number(time[2])];
    const full = (divisions * beats * 4) / beatType;
    const len = measureLength(m);
    bars.push(frac(beats, beatType));
    const isShort = len > 0 && len < full;
    // What musicxml2ly will pad the bar with, as a fraction of a whole note.
    if (isShort && i > 0) short.push({ measure: i + 1, pad: frac(full - len, 4 * divisions) });
    if (i === 0 || (prevFinal && time)) {
      const f = frac(len, 4 * divisions);
      starts.push({ measure: i + 1, title: null, partial: isShort ? `1*${f[0]}/${f[1]}` : null });
    }
    prevFinal = /<barline\b[^>]*location="right"[^>]*>(?:(?!<\/barline>)[\s\S])*<bar-style>\s*light-heavy/.test(m);
  });
  if (starts.length < 2) return { xml, sections: [], short: [], bars: [] };

  // Titles: large plain text in any part, at its song's first bar or a few bars
  // before it (MuseScore hangs a title frame's text on the system above).
  const titles = [];
  for (const part of xml.matchAll(/<part\s+id="[^"]+"[^>]*>([\s\S]*?)<\/part>/g)) {
    let i = 0;
    for (const m of part[1].matchAll(/<measure\b[^>]*>[\s\S]*?<\/measure>/g)) {
      i++;
      for (const w of m[0].matchAll(/<words\b([^>]*)>([^<]+)<\/words>/g)) {
        const size = Number(w[1].match(/font-size="([\d.]+)"/)?.[1] ?? 0);
        if (size >= 14 && !/font-weight="bold"/.test(w[1]) && w[2].trim()) titles.push({ measure: i, text: decode(w[2]).trim() });
      }
    }
  }
  for (const t of titles.sort((a, b) => a.measure - b.measure)) {
    const s = starts.find((x) => x.measure >= t.measure && x.measure - t.measure <= 8);
    if (s && !s.title) s.title = t.text;
  }

  // Bars numbered 1…n in every part.
  const renumbered = xml.replace(/(<part\s+id="[^"]+"[^>]*>)([\s\S]*?)(<\/part>)/g, (_, open, body, close) => {
    let n = 0;
    return (
      open +
      body.replace(/<measure\b([^>]*)>/g, (tag, attrs) => {
        n++;
        // musicxml2ly misplaces the notes around an implicit bar anywhere but at
        // the start; as an ordinary bar it is padded with skips (markSections trims them).
        let a = attrs.replace(/\snumber="[^"]*"/, ` number="${n}"`);
        if (n > 1) a = a.replace(/\simplicit="[^"]*"/, '');
        return `<measure${a}>`;
      }) +
      close
    );
  });
  return { xml: renumbered, sections: starts, short, bars };
}

/** A length as a fraction of a whole note: "2." → [3, 4], "4*5" → [5, 4]. */
function skipLength(base, dots, mul, div) {
  let n = 2 ** (dots.length + 1) - 1;
  let d = Number(base) * 2 ** dots.length;
  n *= Number(mul || 1);
  d *= Number(div || 1);
  return frac(n, d);
}

const add = (a, b) => frac(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
const sub = (a, b) => add(a, [-b[0], b[1]]);
const less = (a, b) => a[0] * b[1] < b[0] * a[1];

/**
 * Everything in a stretch of music that takes time, in order: notes, chords,
 * rests and skips with their lengths. Null when the stretch holds something
 * this does not measure (tuplets, grace notes).
 */
function timed(text) {
  if (/\\(?:times|tuplet|grace|acciaccatura|appoggiatura|afterGrace)\b/.test(text)) return null;
  // Blank out what is not music, keeping every index where it was.
  const blank = (m) => ' '.repeat(m.length);
  const music = text.replace(/"(?:[^"\\]|\\.)*"/g, blank).replace(/%[^\n]*/g, blank).replace(/\\[A-Za-z]+/g, blank).replace(/#[^\s{}]+/g, blank);
  const out = [];
  let last = [1, 4];
  const re = /(?<![A-Za-z'",<])(?:(<[^<>]*>)|(?:([sSrR])|[a-g](?:is|es|isis|eses)?[',]*[!?]?))(?:(\d+)(\.*)(?:\*(\d+)(?:\/(\d+))?)?)?(?![A-Za-z\d*])/g;
  for (const m of music.matchAll(re)) {
    if (m[3]) last = skipLength(m[3], m[4], m[5], m[6]);
    out.push({ at: m.index, end: m.index + m[0].length, skip: m[2] === 's', len: last });
  }
  return out;
}

/**
 * A short bar as musicxml2ly wrote it is filled out to the time signature with
 * a skip: after the bar's notes, or — in a voice silent there — somewhere inside
 * a skip that spans its silent bars. musicxml2ly marks a bar ("% 12") only where
 * the voice plays, so the padding is found by counting time back from the next
 * mark: the bars between are whole. Take the padding off the skips lying there,
 * and drop the bar check after the short bar, which it cannot pass.
 *
 * @param {string} v                 One voice's music; bars before `measure` already trimmed.
 * @param {{ measure: number, pad: [number, number] }} bar
 * @param {Array<[number, number]>} bars  Every bar's full length, bar 1 first.
 */
function trimShortBar(v, { measure, pad }, bars) {
  const markers = [...v.matchAll(/%\s*(\d+)[ \t]*\n/g)].map((m) => ({ n: Number(m[1]), at: m.index, end: m.index + m[0].length }));
  const next = markers.find((m) => m.n > measure);
  const end = next ? next.at : v.lastIndexOf('}');
  const before = markers.filter((m) => m.n <= measure && m.at < end).pop();
  const start = before ? before.end : v.indexOf('{') + 1;
  let seg = v.slice(start, end);
  const played = next?.n === measure + 1;
  const items = timed(seg);
  if (!items) return v;
  // The padding lies from `from` to `to`, counted back from the end of the stretch.
  let from = [0, 1];
  for (let n = measure + 1; n < (next ? next.n : bars.length + 1); n++) from = add(from, bars[n - 1] ?? [1, 1]);
  const to = add(from, pad);
  let t = [0, 1];
  for (const it of items.reverse()) {
    const lo = t;
    t = add(t, it.len);
    if (!less(lo, to)) break;
    if (!less(from, t)) continue;
    if (!it.skip) return v; // notes where the padding should be: leave the bar alone
    const cut = sub(less(t, to) ? t : to, less(lo, from) ? from : lo);
    const left = sub(it.len, cut);
    seg = seg.slice(0, it.at) + (left[0] > 0 ? `s1*${left[0]}/${left[1]}` : '') + seg.slice(it.end);
  }
  if (less(t, to)) return v;
  if (played) seg = seg.replace(/\|(\s*)$/, '$1');
  return v.slice(0, start) + seg + v.slice(end);
}

const lyString = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Mark each song's start in a musicxml2ly conversion of a score songSections
 * renumbered. Every voice gets `\mbbbSong "Title"` (a staff's second voice the
 * silent `\mbbbSongQuiet`) and the pickup's `\partial` at the start of the
 * song's first bar; the first song only its title. musicxml2ly's bar-number
 * checks are dropped: each song counts its bars from 1.
 *
 * @param {string} ly
 * @param {SongSection[]} sections
 * @param {Array<{ measure: number, pad: [number, number] }>} [short]  songSections' short bars.
 * @param {Array<[number, number]>} [bars]  songSections' bar lengths.
 * @returns {string}
 */
export function markSections(ly, sections, short = [], bars = []) {
  if (sections.length < 2) return ly;
  // A staff's extra voices (\voiceTwo …) must not repeat the title.
  const quiet = new Set([...ly.matchAll(/\\voice(?:Two|Three|Four)\s+\\([A-Za-z]+)/g)].map((m) => m[1]));
  let out = ly;
  for (const [name, text] of musicVariables(ly)) {
    if (/Lyrics/.test(name) || /=\s*\\(?:lyric|chord|figure)mode/.test(text)) continue;
    const song = quiet.has(name) ? () => '\\mbbbSongQuiet' : (s) => `\\mbbbSong ${lyString(s.title ?? '')}`;
    let v = text;
    for (const s of sections) {
      const mark = `${song(s)}${s.partial ? ` \\partial ${s.partial}` : ''}`;
      if (s.measure === 1) {
        // The file's own pickup is musicxml2ly's; only the title is added.
        if (!quiet.has(name) && s.title) v = v.replace(/\{/, `{ \\mbbbSongFirst ${lyString(s.title)}`);
        continue;
      }
      // A bar begins after the bar check that names it: "| % 21" or "| \barNumberCheck #21".
      v = v.replace(new RegExp(`(\\|\\s*(?:%\\s*${s.measure}|\\\\barNumberCheck\\s*#${s.measure})[ \\t]*\\n)`), (m) => `${m}    ${mark}\n`);
    }
    v = v.replace(/\\barNumberCheck\s*#(\d+)/g, '% $1');
    for (const s of [...short].sort((a, b) => a.measure - b.measure)) v = trimShortBar(v, s, bars);
    out = out.replace(text, () => v);
  }
  return out;
}

/**
 * The LilyPond definitions a marked score needs, for one kind of output:
 * 'letter' (a Letter part), 'lyre', 'score' (the full score) or 'midi'.
 */
export function sectionDefs(kind) {
  if (kind === 'midi') {
    return 'mbbbSong = #(define-music-function (title) (string?) #{ #})\nmbbbSongQuiet = { }\nmbbbSongFirst = #(define-music-function (title) (string?) #{ #})';
  }
  // A Letter part never turns the page inside a song: page breaks are forbidden
  // everywhere and allowed again only where a song starts, so a song that does
  // not fit under the one before moves whole to the next page.
  const part = kind === 'letter';
  const brk = kind === 'lyre' ? '\\pageBreak' : part ? "\\break \\once \\override Score.NonMusicalPaperColumn.page-break-permission = #'allow" : '\\break';
  return [
    ...(part ? ['\\layout { \\context { \\Score \\override NonMusicalPaperColumn.page-break-permission = ##f } }'] : []),
    // No courtesy key or time signature after the song before: the new one prints with its own first line.
    `mbbbSong = #(define-music-function (title) (string?) #{ \\bar "|." ${brk} \\once \\set Staff.printKeyCancellation = ##f \\once \\set Staff.explicitKeySignatureVisibility = #end-of-line-invisible \\once \\override Staff.TimeSignature.break-visibility = #end-of-line-invisible \\set Score.currentBarNumber = #1 \\sectionLabel \\markup \\bold #title #})`,
    `mbbbSongQuiet = { }`,
    `mbbbSongFirst = #(define-music-function (title) (string?) #{ \\sectionLabel \\markup \\bold #title #})`,
  ].join('\n');
}
