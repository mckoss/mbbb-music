// copyist: read a part PDF that a notation program wrote (MuseScore, LilyPond,
// Finale, Sibelius …) from its vectors — the music font's glyphs, staff lines,
// stems and beams — instead of guessing from pixels as Audiveris does. It is the
// first reader for every part (PLAN.md 1c); Audiveris is the fallback when
// copyist refuses the PDF (a scan, an unknown music font) or its reading fails
// the bar-structure check below, and when an admin picks it for a song.
//
// The binary is our small CLI (native/copyist-read) over a vendored snapshot of
// https://github.com/fermata-music/copyist (vendor/copyist/SNAPSHOT.md).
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

/** The vendored copyist revision (vendor/copyist/SNAPSHOT.md); part of the reading's cache key. */
export const COPYIST_SNAPSHOT = '6ba6e58';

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
  // Band parts carry no words to sing; copyist takes some instructions printed
  // under the staff ("tight", "16th note swing") for lyrics.
  xml = xml.replace(/<lyric\b[\s\S]*?<\/lyric>/g, '');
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
