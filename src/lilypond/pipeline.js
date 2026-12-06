// The LilyPond production pipeline for one song (PLAN.md "Pipeline Shape"):
//
//   .mscz ──MuseScore──▶ MusicXML ──musicxml2ly + fixups──▶ LilyPond source
//   LilyPond ──▶ full score PDF, per-part letter + lyre PDFs, MIDI
//   MIDI ──fluidsynth + lame──▶ full-band MP3
//   MuseScore MIDI vs LilyPond MIDI ──▶ per-part fidelity report
//
// MuseScore is only the importer here; every player-facing output is rendered
// by LilyPond (and fluidsynth for audio). The function works in a scratch
// directory and returns the output files for the caller to store.

import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { resolveMscore, runMscore } from '../scores/musescore.js';
import { readParts, readTitle, readSwing, markCues, fixRests } from './musicxml.js';
import { planSong, fullScoreLy, partLy, midiLy, LY_FORMATS, LYRE_TRIM } from './generate.js';
import { stampCorners } from '../scores/stamp.js';
import { parseMidi, compareMidi } from './midi.js';

const execFileP = promisify(execFile);

/** Tool locations, overridable by environment (see Dockerfile). */
export function toolPaths(env = process.env) {
  return {
    lilypond: env.LILYPOND_BIN || 'lilypond',
    musicxml2ly: env.MUSICXML2LY_BIN || 'musicxml2ly',
    fluidsynth: env.FLUIDSYNTH_BIN || 'fluidsynth',
    lame: env.LAME_BIN || 'lame',
    soundfont: env.SOUNDFONT_PATH || MUSESCORE_GENERAL,
  };
}

/** The sampled General MIDI sound set the band MP3 plays (Debian `musescore-general-soundfont`, MIT). */
export const MUSESCORE_GENERAL = '/usr/share/sounds/sf3/MuseScore_General_Full.sf3';
/** Fallback when it is missing (Debian `fluid-soundfont-gm`). */
export const FLUIDR3 = '/usr/share/sounds/sf2/FluidR3_GM.sf2';

/** The first sound set that exists: the configured one, else MuseScore_General, else FluidR3. */
export async function pickSoundfont(configured) {
  for (const path of [configured, MUSESCORE_GENERAL, FLUIDR3]) if (path && (await exists(path))) return path;
  return configured;
}

/**
 * fluidsynth arguments for the band MP3's WAV: no chorus (it smears brass),
 * a medium hall reverb, and headroom (-g 0.5) so loud tutti passages don't
 * clip before the MP3 is peak-normalised.
 */
export function fluidsynthArgs(soundfont, midiPath, wavPath) {
  return [
    '-ni', '-q', '-g', '0.5', '-r', '44100', '-F', wavPath,
    '-C', '0', '-R', '1',
    '-o', 'synth.reverb.room-size=0.55', '-o', 'synth.reverb.damp=0.35',
    '-o', 'synth.reverb.width=0.8', '-o', 'synth.reverb.level=0.35',
    '-o', 'synth.polyphony=512',
    soundfont, midiPath,
  ];
}

/**
 * Peak of a 16-bit PCM WAV, 0..1 (0 when the file isn't one, so callers
 * leave the level alone).
 *
 * @param {Buffer} wav
 */
export function wavPeak(wav) {
  if (wav.length < 12 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return 0;
  let off = 12;
  let bits = 0;
  while (off + 8 <= wav.length) {
    const id = wav.toString('ascii', off, off + 4);
    const size = wav.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') bits = wav.readUInt16LE(body + 14);
    if (id === 'data') {
      if (bits !== 16) return 0;
      let peak = 0;
      const end = Math.min(body + size, wav.length - 1);
      for (let i = body; i < end; i += 2) {
        const v = Math.abs(wav.readInt16LE(i));
        if (v > peak) peak = v;
      }
      return peak / 32768;
    }
    off = body + size + (size & 1);
  }
  return 0;
}

/** lame arguments: highest-quality VBR, scaled so the peak sits at -1 dBFS. */
export function lameArgs(peak, wavPath, mp3Path) {
  const scale = peak > 0 ? Math.min(0.891 / peak, 8) : 1;
  return ['--quiet', '-V', '0', '-q', '0', '--scale', scale.toFixed(3), wavPath, mp3Path];
}

/** Local render timestamp `YYYY-MM-DD HH:MM`, the same stamp the MuseScore builder prints. */
export function renderStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * The footer's source note: "LilyPond 2.24.3 · from MuseScore master".
 * @param {string} lilypondVersion  First line of `lilypond --version`.
 * @param {string} [source]
 */
export function sourceNote(lilypondVersion, source) {
  const m = /(\d+\.\d+(?:\.\d+)?)/.exec(lilypondVersion || '');
  const engraver = m ? `LilyPond ${m[1]}` : 'LilyPond';
  return source ? `${engraver} · ${source}` : engraver;
}

/**
 * Stamp the app-owned header and render date onto a LilyPond PDF, matching the
 * MuseScore-built parts: Letter gets a large centered title, the part on the
 * left, page number right and the date bottom-right; Lyre gets one
 * "Title - Part" line, the card's cut guides, and the date bottom-right in the
 * card's 1/4" footer band (LY_FORMATS.lyre stops the music 0.25" above the cut). `note`
 * (the engraver and where the master came from) is printed before the date.
 */
export async function stampOutput(path, { title, part, format, date, note }) {
  if (format === 'lyre') {
    // 13 pt, 10 pt down: LilyPond keeps the first system (marks and ledger
    // notes included) below the 0.5" band, so a larger line still clears it.
    await stampCorners(path, { header: `${title} - ${part}`, headerSize: 13, topPad: 10, date, note, datePosition: 'bottomRight', trim: LYRE_TRIM });
  } else {
    await stampCorners(path, { title, header: part, headerSize: 10, titleSize: 17, date, note, datePosition: 'bottomRight' });
  }
}

/** A part at or above this match rate passes the fidelity check. */
export const PASS_THRESHOLD = 0.95;

async function run(bin, args, opts = {}) {
  return execFileP(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout ?? 10 * 60 * 1000, cwd: opts.cwd });
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Run async jobs with at most `n` in flight. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

/**
 * Compile one LilyPond source; resolves to the produced file path (PDF, or MIDI
 * for a \midi-only score) or throws with LilyPond's error lines.
 */
async function compile(tools, dir, base, source, ext = 'pdf') {
  const lyPath = join(dir, `${base}.ly`);
  await writeFile(lyPath, source);
  try {
    await run(tools.lilypond, ['-dno-point-and-click', '-o', base, `${base}.ly`], { cwd: dir });
  } catch (err) {
    const lines = String(err.stderr || err.message)
      .split('\n')
      .filter((l) => /error/i.test(l))
      .slice(0, 5)
      .join('\n');
    throw new Error(`LilyPond failed on ${base}: ${lines || err.message}`);
  }
  const out = join(dir, `${base}.${ext}`);
  if (!(await exists(out))) throw new Error(`LilyPond produced no ${ext} for ${base}`);
  return out;
}

/**
 * @typedef {Object} PipelineOutput
 * @property {string} path
 * @property {string} name     Standardized, app-generated filename.
 * @property {'score'|'part'|'audio'|'source'} kind
 * @property {string} [format] letter | lyre
 * @property {string} [part]   Part display name.
 * @property {{ from: string, to: string, partNumber: number | null }} [transposition]
 *   Another instrument's part, transposed to be read on `to`.
 */

/**
 * @typedef {Object} PipelineReport
 * @property {string} title
 * @property {Array<{ name: string, slug: string, drums: boolean }>} parts
 * @property {import('./midi.js').PartCheck[]|null} checks
 * @property {boolean} passed      Every pitched part at or above PASS_THRESHOLD.
 * @property {string[]} warnings
 * @property {Record<string, string>} versions
 */

/**
 * Convert one MuseScore master into LilyPond-rendered outputs.
 *
 * @param {object} opts
 * @param {string} opts.input      Path to the .mscz master.
 * @param {string} opts.songSlug   Stable song slug (prefix for output names).
 * @param {string} opts.title      Display title for headers.
 * @param {string} opts.workDir    Empty scratch directory.
 * @param {string[]} [opts.formats]  Part formats (default letter + lyre).
 * @param {boolean} [opts.audio]   Render the MP3 (default true).
 * @param {boolean} [opts.altoHorn]  Add E♭ alto horn parts transcribed from the trombones.
 * @param {(msg: string) => void} [opts.log]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {Promise<{ outputs: PipelineOutput[], report: PipelineReport }>}
 */
export async function convertMscz(opts) {
  const { input, workDir } = opts;
  const log = opts.log ?? (() => {});
  const warnings = [];
  await mkdir(workDir, { recursive: true });

  // MuseScore: MusicXML for conversion, MIDI as the fidelity reference.
  const { bin: mscore, version: mscoreVersion } = await resolveMscore(opts.env);
  // MuseScore picks the input format from the extension; content-store blobs
  // have none, so work from a named copy.
  const master = join(workDir, 'master.mscz');
  await copyFile(input, master);
  const xmlPath = join(workDir, 'source.musicxml');
  const refMidi = join(workDir, 'reference.mid');
  log('Exporting MusicXML from MuseScore');
  try {
    await runMscore(mscore, ['-f', '-o', xmlPath, master]);
  } catch (err) {
    const why = String(err.stderr || '').split('\n').filter((l) => /error|fail|cannot|unable/i.test(l)).slice(-3).join(' ');
    throw new Error(`MuseScore could not open the master${why ? `: ${why}` : ''}`);
  }
  let haveRef = true;
  try {
    await runMscore(mscore, ['-f', '-o', refMidi, master]);
  } catch {
    haveRef = false;
    warnings.push('MuseScore could not export reference MIDI; fidelity check skipped.');
  }
  return renderMusicXml({
    ...opts,
    source: opts.source ?? 'from MuseScore master',
    xmlPath,
    referenceMidi: haveRef ? refMidi : null,
    warnings,
    versions: { musescore: mscoreVersion },
    log,
  });
}

/**
 * Render a MusicXML score with LilyPond: full score, optionally every part in
 * each print format, the LilyPond master, MIDI, and the band MP3. Shared by the
 * MuseScore path and the OMR (PDF-only) path.
 *
 * @param {object} opts
 * @param {string} opts.xmlPath          MusicXML (score-partwise) to render.
 * @param {string} opts.songSlug
 * @param {string} [opts.title]
 * @param {string} opts.workDir
 * @param {string|null} [opts.referenceMidi]  MIDI to check against (MuseScore's).
 * @param {boolean} [opts.parts]         Engrave per-part PDFs (default true).
 * @param {boolean} [opts.altoHorn]      Also engrave E♭ alto horn parts made
 *                                       from the trombone parts (derive.js).
 * @param {boolean} [opts.saxTrumpet]    Engrave a B♭ trumpet transposition of
 *                                       each alto sax part (default true, even
 *                                       for a draft).
 * @param {string[]} [opts.formats]
 * @param {boolean} [opts.audio]
 * @param {string} [opts.source]        Where the master came from, for the PDF
 *   footer ("from MuseScore master", "from band PDFs (OMR)").
 * @param {string[]} [opts.warnings]     Warnings collected so far.
 * @param {Record<string,string>} [opts.versions]
 * @param {(msg: string) => void} [opts.log]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {Promise<{ outputs: PipelineOutput[], report: PipelineReport }>}
 */
export async function renderMusicXml(opts) {
  const { xmlPath, songSlug, workDir } = opts;
  const log = opts.log ?? (() => {});
  const formats = opts.formats ?? Object.keys(LY_FORMATS);
  // A draft (parts: false) still engraves transpositions: they read the draft's
  // own sax line for another instrument and never stand in for a band part.
  const engraves = (p) => opts.parts !== false || Boolean(p.transposition);
  const tools = toolPaths(opts.env);
  const warnings = opts.warnings ?? [];
  await mkdir(workDir, { recursive: true });

  const xml = await readFile(xmlPath, 'utf8');
  const parts = readParts(xml);
  const title = opts.title || readTitle(xml) || songSlug;

  // musicxml2ly (absolute pitches, so drum notes map by staff position).
  log('Converting MusicXML to LilyPond');
  // Cue notes are tagged first: musicxml2ly would otherwise drop the fact.
  const markedPath = join(workDir, 'marked.musicxml');
  // Rests are made writable too: musicxml2ly crashes on odd-length typeless ones.
  await writeFile(markedPath, markCues(fixRests(xml)));
  const convertedPath = join(workDir, 'converted.ly');
  await run(tools.musicxml2ly, ['--absolute', '--midi', '-o', convertedPath, markedPath]);
  const src = { ...planSong(await readFile(convertedPath, 'utf8'), parts, { altoHorn: Boolean(opts.altoHorn) && opts.parts !== false, saxTrumpet: opts.saxTrumpet !== false }), swing: readSwing(xml) };
  log(`Planned ${src.parts.length} parts${src.swing ? ` (swing ${src.swing.first}:${src.swing.second})` : ''}`);

  // Render with LilyPond.
  const outDir = join(workDir, 'out');
  await mkdir(outDir, { recursive: true });
  const outputs = [];
  const renderDate = opts.renderDate ?? renderStamp();
  let lilypondVersion = '';
  try {
    lilypondVersion = (await run(tools.lilypond, ['--version'])).stdout.split('\n')[0].trim();
  } catch {
    /* reported as empty */
  }
  const note = sourceNote(lilypondVersion, opts.source);
  const scoreSource = fullScoreLy(src, title);
  const jobs = [
    { base: `${songSlug}-score-letter`, source: scoreSource, kind: 'score', format: 'letter', part: 'Full score' },
    ...src.parts.filter(engraves).flatMap((p) =>
      formats.map((f) => ({
        base: `${songSlug}-${p.slug}-${f}`,
        source: partLy(src, p, title, f),
        kind: 'part',
        format: f,
        part: p.name,
        ...(p.transposition ? { transposition: p.transposition } : {}),
      })),
    ),
  ];
  log(`Engraving ${jobs.length} PDF${jobs.length === 1 ? '' : 's'}`);
  await pool(jobs, 3, async (j) => {
    try {
      const path = await compile(tools, outDir, j.base, j.source);
      await stampOutput(path, { title, part: j.part, format: j.format, date: renderDate, note });
      outputs.push({
        path,
        name: `${j.base}.pdf`,
        kind: j.kind,
        format: j.format,
        ...(j.kind === 'part' ? { part: j.part } : {}),
        ...(j.transposition ? { transposition: j.transposition } : {}),
      });
    } catch (err) {
      warnings.push(String(err.message || err));
    }
  });
  if (!outputs.some((o) => o.kind === 'score')) throw new Error(warnings.find((w) => /score-letter/.test(w)) || 'Full score failed');

  // The LilyPond master: the full-score source carries all the music.
  const masterPath = join(outDir, `${songSlug}.ly`);
  await writeFile(masterPath, scoreSource);
  outputs.push({ path: masterPath, name: `${songSlug}.ly`, kind: 'source' });

  // MIDI → fidelity check → MP3.
  let checks = null;
  log('Rendering MIDI');
  const midiPath = await compile(tools, workDir, 'band', midiLy(src), 'midi');
  if (opts.referenceMidi && (await exists(opts.referenceMidi))) {
    checks = compareMidi(parseMidi(await readFile(opts.referenceMidi)), parseMidi(await readFile(midiPath)));
  }
  if (opts.audio !== false) {
    log('Rendering MP3');
    const wav = join(workDir, 'band.wav');
    const mp3 = join(outDir, `${songSlug}-band.mp3`);
    try {
      await run(tools.fluidsynth, fluidsynthArgs(await pickSoundfont(tools.soundfont), midiPath, wav));
      await run(tools.lame, lameArgs(wavPeak(await readFile(wav)), wav, mp3));
      outputs.push({ path: mp3, name: `${songSlug}-band.mp3`, kind: 'audio' });
    } catch (err) {
      warnings.push(`Audio failed: ${String(err.stderr || err.message).split('\n')[0]}`);
    }
  }

  const passed = Boolean(checks) && checks.filter((c) => !c.drums).every((c) => c.match >= PASS_THRESHOLD);
  outputs.sort((a, b) => a.name.localeCompare(b.name));
  return {
    outputs,
    report: {
      title,
      parts: src.parts.map((p) => ({
        name: p.name,
        slug: p.slug,
        drums: p.drums,
        ...(p.derivedFrom ? { derivedFrom: p.derivedFrom, moved: p.moved ?? [], outOfRange: p.outOfRange ?? 0 } : {}),
        ...(p.transposition ? { transposition: p.transposition } : {}),
      })),
      checks,
      passed,
      warnings,
      versions: { ...(opts.versions ?? {}), lilypond: lilypondVersion },
    },
  };
}
