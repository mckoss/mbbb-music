// copyist: read a part PDF that a notation program wrote (MuseScore, LilyPond,
// Finale, Sibelius …) from its vectors — the music font's glyphs, staff lines,
// stems and beams — instead of guessing from pixels as Audiveris does. It is the
// first reader for every part (PLAN.md 1c); Audiveris is the fallback when
// copyist refuses the PDF (a scan, an unknown music font) or its reading fails
// the bar-structure check below, and when an admin picks it for a song.
//
// The binary is our small CLI (native/copyist-read) over our pinned fork of
// https://github.com/fermata-music/copyist (native/copyist-read/README.md).
//
//   copyist-read PART.pdf OUT.musicxml
//     → stdout, one JSON line: { ok: true, snapshot, systems, bars, notes,
//       questions, latent, unread, questionKinds, questionBars, notices }
//       exit 0; or { ok: false, why } exit 3 (refused); exit 2 usage/IO.

import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { abortSignal, throwIfStopped } from '../lilypond/abort.js';
import { repairMeasures } from './score.js';

const execFileP = promisify(execFile);

export const COPYIST_DEFAULT_BIN = '/usr/local/bin/copyist-read';

/** The copyist fork commit native/copyist-read/Cargo.toml pins (short form); part of the reading's cache key. */
export const COPYIST_SNAPSHOT = '671bb2d';

export function copyistBin(env = process.env) {
  return env.COPYIST_BIN || COPYIST_DEFAULT_BIN;
}

/** Whether the copyist CLI is installed and executable. */
export async function copyistAvailable(env = process.env) {
  try {
    await access(copyistBin(env), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** copyist declined the PDF (a scan, an unknown music font …). */
export class CopyistRefused extends Error {}

/**
 * @typedef {Object} CopyistInfo
 * @property {string} snapshot      Vendored copyist revision that read it.
 * @property {number} systems
 * @property {number} bars
 * @property {number} notes
 * @property {number} questions     Bars it doubts (left as read or as rests) — for review / the AI pass.
 * @property {number} unread        Staff bars it could not read (written as rests).
 * @property {Record<string, number>} questionKinds
 * @property {string[]} questionBars
 * @property {string[]} notices
 */

/**
 * Read one PDF with copyist's review mode.
 *
 * @returns {Promise<{ xml: string, info: CopyistInfo }>}
 * @throws {CopyistRefused} when copyist declines the PDF
 */
export async function readWithCopyist(pdfPath, workDir, env = process.env) {
  const out = join(workDir, 'copyist.musicxml');
  let stdout = '';
  try {
    ({ stdout } = await execFileP(copyistBin(env), [pdfPath, out], { timeout: 3 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, signal: abortSignal() }));
  } catch (err) {
    throwIfStopped();
    const e = /** @type {{ code?: number, stdout?: string, message?: string }} */ (err);
    const res = parseLine(e.stdout ?? '');
    if (e.code === 3 && res && res.ok === false) throw new CopyistRefused(String(res.why ?? 'refused'));
    throw new Error(`copyist failed: ${e.message ?? err}`);
  }
  const res = parseLine(stdout);
  if (!res || res.ok !== true) throw new Error('copyist gave no result');
  return {
    xml: await readFile(out, 'utf8'),
    info: {
      snapshot: String(res.snapshot ?? ''),
      systems: Number(res.systems ?? 0),
      bars: Number(res.bars ?? 0),
      notes: Number(res.notes ?? 0),
      questions: Number(res.questions ?? 0),
      unread: Number(res.unread ?? 0),
      questionKinds: res.questionKinds ?? {},
      questionBars: Array.isArray(res.questionBars) ? res.questionBars.map(String) : [],
      notices: Array.isArray(res.notices) ? res.notices.map(String) : [],
    },
  };
}

function parseLine(text) {
  const line = String(text).trim().split('\n').filter(Boolean).at(-1);
  if (!line) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const decode = (s) => s.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** Lower-case words of a text, hyphens and punctuation as spaces: "Af-ter life" → ["af", "ter", "life"]. */
const tokens = (s) => decode(s).toLowerCase().replace(/[^a-z0-9']+/g, ' ').split(' ').filter(Boolean);
/** True when `needle` occurs as a contiguous run in `hay`. */
const runIn = (hay, needle) => needle.length > 0 && hay.some((_, i) => needle.every((t, j) => hay[i + j] === t));
const lyricsOf = (m) => [...m.matchAll(/<lyric\b[\s\S]*?<\/lyric>/g)].map((l) => decode(l[0].match(/<text>([^<]*)<\/text>/)?.[1] ?? ''));
const marksOf = (m) => [...m.matchAll(/<(words|rehearsal)\b[^>]*>([^<]*)<\/\1>/g)].map((w) => tokens(w[2]));

/**
 * Sort copyist's text into lyrics and instructions. copyist reads every text
 * between two lines of music twice: as lyrics of the line above, and as a
 * direction on the line below. For a sung line the lyrics are right (the
 * direction copies print as loose fragments over the next line); for an
 * instruction ("tight 16th note swing", "To Voice", a rehearsal letter) the
 * direction is right and the "lyrics" sit on the wrong line.
 *
 * So lyrics are grouped into blocks (a run of bars, at most one bar apart),
 * and each block is compared with the directions and rehearsal marks from 2
 * bars before it to 8 after: a block those marks cover almost entirely
 * (≥ 75% of its words) is an instruction and its lyrics are dropped; otherwise
 * it is sung, and any words-only direction that just repeats part of it is
 * dropped instead.
 *
 * @param {string} xml  copyist's MusicXML (one part)
 * @returns {{ xml: string, lyrics: number, dropped: number, duplicates: number }}
 */
export function cleanLyrics(xml) {
  const found = [...xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)];
  const measures = found.map((m) => m[0]);
  const marks = measures.map(marksOf);
  /** @type {{ m: number, l: number, t: string, letter: boolean }[]} */
  const stream = [];
  measures.forEach((m, i) =>
    lyricsOf(m).forEach((text, l) => tokens(text).forEach((t) => stream.push({ m: i, l, t, letter: /^[A-Z]$/.test(text.trim()) }))),
  );
  const rehearsals = measures.map((m) => [...m.matchAll(/<rehearsal\b[^>]*>([^<]*)<\/rehearsal>/g)].map((r) => r[1].trim().toLowerCase()));
  /** @type {(typeof stream)[]} */
  const blocks = [];
  for (const w of stream) {
    const last = blocks.at(-1)?.at(-1);
    // A rehearsal letter read as a lyric starts the instruction text printed
    // beside it, even right after a sung line.
    const mark = w.letter && rehearsals.slice(Math.max(0, w.m - 2), w.m + 9).flat().includes(w.t);
    if (last && w.m - last.m <= 1 && !mark) blocks.at(-1)?.push(w);
    else blocks.push([w]);
  }
  const drop = new Set();
  /** Sung blocks: words and the bars after them where a loose copy may print. */
  const sung = [];
  for (const b of blocks) {
    const from = b[0].m;
    const to = b[b.length - 1].m;
    const near = marks.slice(Math.max(0, from - 2), to + 9).flat();
    // Words of the block a mark accounts for: a run of 2+ words of a mark, or
    // a one-word mark ("A", "melody") whole.
    const covered = new Set();
    for (let k = 0; k < b.length; k++) {
      for (const d of near) {
        for (let s0 = 0; s0 < d.length; s0++) {
          let n = 0;
          while (k + n < b.length && s0 + n < d.length && b[k + n].t === d[s0 + n]) n++;
          if (n >= 2 || (n === 1 && d.length === 1)) for (let j = 0; j < n; j++) covered.add(k + j);
        }
      }
    }
    if (covered.size / b.length >= 0.75) for (const w of b) drop.add(`${w.m}:${w.l}`);
    else sung.push({ words: b.map((w) => w.t), from, to });
  }
  let dropped = 0;
  let duplicates = 0;
  const cleaned = measures.map((m, i) => {
    let l = -1;
    const kept = m.replace(/<lyric\b[\s\S]*?<\/lyric>/g, (x) => {
      l += 1;
      if (!drop.has(`${i}:${l}`)) return x;
      dropped += 1;
      return '';
    });
    const lines = sung.filter((b) => i >= b.from && i <= b.to + 8);
    if (!lines.length) return kept;
    return kept.replace(/<direction\b[\s\S]*?<\/direction>/g, (d) => {
      // Only a direction that is nothing but words (no dynamic, tempo, mark …).
      const ws = [...d.matchAll(/<words\b[^>]*>([^<]*)<\/words>/g)].map((w) => tokens(w[1]));
      if (!ws.length || /<(?:dynamics|metronome|rehearsal|wedge|segno|coda|pedal|octave-shift|sound)\b/.test(d)) return d;
      if (!ws.every((w) => lines.some((b) => runIn(b.words, w)))) return d;
      duplicates += 1;
      return '';
    });
  });
  let out = xml;
  for (let i = found.length - 1; i >= 0; i--) {
    if (cleaned[i] !== measures[i]) out = out.slice(0, found[i].index) + cleaned[i] + out.slice(found[i].index + measures[i].length);
  }
  const lyrics = cleaned.reduce((n, m) => n + lyricsOf(m).length, 0);
  return { xml: out, lyrics, dropped, duplicates };
}

/** Ordinal (1-based) of the first bar of every system after the first. */
export function systemStarts(xml) {
  const measures = [...xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)].map((m) => m[0]);
  const starts = [];
  measures.forEach((m, i) => {
    if (i > 0 && /<print\b[^>]*new-(?:system|page)="yes"/.test(m)) starts.push(i + 1);
  });
  return starts;
}

/**
 * Check copyist's bar structure against the measure numbers printed at each
 * system start, and fix the one thing it gets wrong that we can fix: a
 * multi-bar rest kept as one bar (the notes are right; the rest is short).
 *
 * - A constant offset between its bars and the printed numbers is fine (a part
 *   numbered from where it enters, or a pickup).
 * - Where the offset grows from one system to the next, that system lost bars
 *   of rest: `repairMeasures` expands its rest bar (as it does for Audiveris).
 * - A different number of systems, or a system with more bars than printed,
 *   means the structure was misread: reject, and read with Audiveris instead.
 *
 * @param {string} xml       copyist's MusicXML (one part)
 * @param {number[]} printed `systemStartNumbers` of the PDF
 * @returns {{ ok: true, xml: string, notes: string[] } | { ok: false, reason: string }}
 */
export function checkStructure(xml, printed) {
  // Keep the words players sing (a vocal section's lyrics), drop the
  // instructions copyist took for lyrics and its loose copies of lyric lines.
  xml = cleanLyrics(xml).xml;
  const starts = systemStarts(xml);
  if (!printed.length) return { ok: true, xml, notes: ['No printed measure numbers; bar structure not checked.'] };
  if (starts.length !== printed.length) {
    return { ok: false, reason: `it found ${starts.length + 1} lines of music where the printed bar numbers show ${printed.length + 1}` };
  }
  const offset = printed[0] - starts[0];
  for (let i = 1; i < starts.length; i++) {
    const grew = printed[i] - starts[i] - (printed[i - 1] - starts[i - 1]);
    if (grew < 0) return { ok: false, reason: `line ${i} has ${-grew} more bar${grew === -1 ? '' : 's'} than its printed numbers allow` };
  }
  if (offset < 0) return { ok: false, reason: 'its first lines hold more bars than the printed numbers allow' };
  const notes = [];
  if (offset > 0) notes.push(`The part's printed bar numbers start ${offset} bar${offset === 1 ? '' : 's'} later than its first bar.`);
  // Expand collapsed multi-bar rests to the printed system lengths (numbers
  // shifted by the constant offset, so system 1 starts at bar 1).
  const fixed = repairMeasures(xml, [1, ...printed.map((n) => n - offset)]);
  const after = systemStarts(fixed.xml);
  const bad = after.findIndex((s, i) => s !== printed[i] - offset);
  if (bad >= 0) return { ok: false, reason: `line ${bad + 2} is short of bars and has no rest to expand` };
  notes.push(...fixed.notes.filter((n) => !/^No printed measure numbers/.test(n)));
  return { ok: true, xml: fixed.xml, notes };
}
