// The LilyPond production pipeline for one song (PLAN.md "Pipeline Shape"):
//
//   .mscz ──MuseScore──▶ MusicXML ──musicxml2ly + fixups──▶ LilyPond source
//   LilyPond ──▶ full score PDF, per-part letter + lyre PDFs, MIDI
//   MIDI ──shape.js──▶ shaped MIDI ──fluidsynth + lame──▶ full-band MP3
//   MuseScore MIDI vs LilyPond MIDI ──▶ per-part fidelity report
//
// MuseScore is only the importer here; every player-facing output is rendered
// by LilyPond (and fluidsynth for audio). The function works in a scratch
// directory and returns the output files for the caller to store.
//
// With a build cache (build-cache.js), every expensive step is keyed by its
// inputs and skipped when they haven't changed: the MuseScore export by the
// master's bytes, each PDF by its LilyPond source text, the MIDI by the MIDI
// score, the MP3 by the MIDI, sound set and render settings. The cheap
// MusicXML → LilyPond step always runs, so code changes reach the sources and
// only the outputs whose source text changed are made again. Each skip is
// reported in `report.reused`.

import { execFile } from 'node:child_process';

import { abortSignal, throwIfStopped } from './abort.js';
import { copyFile, mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { resolveMscore, runMscore } from '../scores/musescore.js';
import { readParts, readTitle, readSwing, markCues, fixRests, systemWords } from './musicxml.js';
import { songSections, markSections } from './sections.js';
import { planSong, fullScoreLy, partLy, midiLy, midiFromScoreLy, LY_FORMATS, LYRE_TRIM } from './generate.js';
import { renderStamp, stampCorners, pageCount } from '../scores/stamp.js';
import { hashFile, noCache, stepKey } from './build-cache.js';
import { parseMidi, compareMidi } from './midi.js';
import { shapeMidi, shapeSettings } from './shape.js';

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
 * fluidsynth shell commands that have no `-o` setting: run from a file passed
 * with `-f` (`writeSynthConfig`). `interp 7` is seventh-order sinc
 * interpolation on every channel, the cleanest resampling fluidsynth has
 * (the default is fourth-order).
 */
export const SYNTH_COMMANDS = 'interp 7\n';

/** Write the fluidsynth command file into `dir` and return its path. */
export async function writeSynthConfig(dir) {
  const path = join(dir, 'fluidsynth.cfg');
  await writeFile(path, SYNTH_COMMANDS);
  return path;
}

/**
 * fluidsynth arguments for the band MP3's WAV: no chorus (it smears brass),
 * a medium hall reverb, headroom (-g 0.5) so loud tutti passages don't clip
 * before the MP3 is peak-normalised, and the command file from
 * `writeSynthConfig` when given.
 */
export function fluidsynthArgs(soundfont, midiPath, wavPath, configPath) {
  return [
    '-ni', '-q', '-g', '0.5', '-r', '44100', '-F', wavPath,
    ...(configPath ? ['-f', configPath] : []),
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

/** Render timestamp in the builder's time zone, the same stamp the MuseScore builder prints. */
export { renderStamp };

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
  throwIfStopped();
  return execFileP(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout ?? 10 * 60 * 1000, cwd: opts.cwd, signal: abortSignal() });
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
async function compile(tools, dir, base, source, ext = 'pdf', onStderr = (/** @type {string} */ _s) => {}) {
  const lyPath = join(dir, `${base}.ly`);
  await writeFile(lyPath, source);
  try {
    const r = await run(tools.lilypond, ['-dno-point-and-click', '-o', base, `${base}.ly`], { cwd: dir });
    onStderr(String(r.stderr ?? ''));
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

/** Version of the fit search (`compileFit`): part of every engraving's cache key. */
const FIT_RECIPE = 2;

/**
 * Engrave one PDF. A part with `sizes` is fitted like the MuseScore-built
 * parts: engraved at the smallest staff size to find the fewest pages it
 * needs, then at the largest size that still fits in those pages (a binary
 * search up the ladder; page count grows with size), and engraved once more
 * at that size spread evenly over exactly those pages, as `outDir/<base>.pdf`.
 *
 * @returns {Promise<{ path: string, stderr: string, pt?: number, pages?: number }>}
 */
async function compileFit(tools, workDir, outDir, j) {
  if (!j.sizes?.length) {
    let stderr = '';
    const path = await compile(tools, outDir, j.base, j.source, 'pdf', (e) => (stderr = e));
    return { path, stderr };
  }
  const dir = join(workDir, 'fit');
  await mkdir(dir, { recursive: true });
  /** @type {Map<number, { path: string, stderr: string, pages: number }>} */
  const tried = new Map();
  // The search packs pages full (LilyPond's own breaker balances pages and
  // can take one more than the music needs); the final engraving spreads the
  // music evenly over exactly that many pages.
  const paper = (source, line) => source.replace('\\paper {\n', `\\paper {\n  ${line}\n`);
  const at = async (i) => {
    if (!tried.has(i)) {
      let stderr = '';
      const path = await compile(tools, dir, `${j.base}-${i}`, paper(j.sizes[i].source, 'page-breaking = #ly:minimal-breaking'), 'pdf', (e) => (stderr = e));
      tried.set(i, { path, stderr, pages: await pageCount(path) });
    }
    return /** @type {{ path: string, stderr: string, pages: number }} */ (tried.get(i));
  };
  const budget = (await at(0)).pages;
  let best = 0;
  let lo = 1;
  let hi = j.sizes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((await at(mid)).pages <= budget) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  let stderr = '';
  const path = await compile(tools, outDir, j.base, paper(j.sizes[best].source, `page-count = ${budget}`), 'pdf', (e) => (stderr = e));
  return { path, stderr, pt: j.sizes[best].pt, pages: await pageCount(path) };
}

/**
 * Bar-count problems LilyPond reported while engraving one PDF. musicxml2ly
 * puts a `\\barNumberCheck` every 10 bars and a bar check at every barline, so
 * a bar holding too much or too little time (and every bar after it then
 * engraving one bar off) shows here, as does a rehearsal mark LilyPond had to
 * drop. The first drift is the one to fix; later checks repeat it.
 *
 * @param {string} stderr  LilyPond's log for one file
 * @param {string} what    the part (or "Full score") it engraved
 * @returns {string[]}
 */
export function barProblems(stderr, what) {
  const out = [];
  const drift = [...stderr.matchAll(/warning: Bar number is (\d+); expected (\d+)/g)];
  if (drift.length) {
    const [, got, want] = drift[0];
    out.push(`${what}: bar count off — LilyPond engraved bar ${got} where bar ${want} was expected, so a bar before it holds the wrong length${drift.length > 1 ? ` (${drift.length} checks off)` : ''}.`);
  }
  const failed = (stderr.match(/warning: barcheck failed/g) ?? []).length;
  if (failed && !drift.length) out.push(`${what}: ${failed} bar${failed === 1 ? '' : 's'} of the wrong length (LilyPond bar check).`);
  const marks = (stderr.match(/discarding event: `ad-hoc-mark-event'/g) ?? []).length;
  if (marks) out.push(`${what}: ${marks} rehearsal mark${marks === 1 ? '' : 's'} dropped (two marks on one bar).`);
  return out;
}

/**
 * @typedef {Object} PipelineOutput
 * @property {string} path
 * @property {string} name     Standardized, app-generated filename.
 * @property {'score'|'part'|'audio'|'source'} kind
 * @property {string} [format] letter | lyre
 * @property {string} [part]   Part display name.
 * @property {{ from: string, to: string, partNumber: number | null, octave?: number }} [transposition]
 *   Another instrument's part, transposed to be read on `to`.
 * @property {boolean} [reused]  Taken from the build cache: its inputs had not changed.
 */

/**
 * @typedef {Object} PipelineReport
 * @property {string} title
 * @property {Array<{ name: string, slug: string, drums: boolean }>} parts
 * @property {import('./midi.js').PartCheck[]|null} checks
 * @property {boolean} passed      Every pitched part at or above PASS_THRESHOLD.
 * @property {string[]} warnings
 * @property {Record<string, string>} versions
 * @property {string[]} [reused]   Steps skipped because their inputs had not changed, in words.
 */

/**
 * @typedef {Object} PipelineResult
 * @property {PipelineOutput[]} outputs
 * @property {PipelineReport} report
 * @property {{ path: string, tracks: string[] | null }} midi  The band MIDI and the
 *   part each track after the tempo track plays (null when they can't be matched).
 * @property {string} xmlPath  The MusicXML the sources were made from.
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
 * @param {Array<{ from: string, partNumber: number | null, to: string, octave?: number }>} [opts.readAs]  "Read as" transpositions to engrave too.
 * @param {import('./build-cache.js').BuildCache} [opts.cache]  Reuse unchanged steps.
 * @param {string} [opts.renderDate]  Date stamp printed on the PDFs (renderStamp).
 * @param {boolean} [opts.force]   Redo every step (still fills the cache).
 * @param {string[]} [opts.reused] Collects the skipped steps.
 * @param {string} [opts.source]
 * @param {(msg: string) => void} [opts.log]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {Promise<PipelineResult>}
 */
export async function convertMscz(opts) {
  const { input, workDir } = opts;
  const log = opts.log ?? (() => {});
  const warnings = [];
  await mkdir(workDir, { recursive: true });

  // MuseScore: MusicXML for conversion, MIDI as the fidelity reference.
  const { bin: mscore, version: mscoreVersion } = await resolveMscore(opts.env);
  const cache = opts.cache ?? noCache;
  const reused = opts.reused ?? [];
  const masterSha = await hashFile(input);
  const xmlKey = stepKey('export', masterSha, mscoreVersion, 'musicxml');
  const midiKey = stepKey('export', masterSha, mscoreVersion, 'midi');
  const [xmlHit, midiHit] = opts.force ? [null, null] : [await cache.get(xmlKey), await cache.get(midiKey)];
  if (xmlHit && midiHit) {
    log('MuseScore master unchanged — reusing its MusicXML export');
    reused.push('MuseScore export: reused — the MuseScore master has not changed since it was last exported.');
    return renderMusicXml({
      ...opts,
      source: opts.source ?? 'from MuseScore master',
      xmlPath: xmlHit.path,
      referenceMidi: midiHit.path,
      warnings,
      reused,
      versions: { musescore: mscoreVersion },
      log,
    });
  }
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
  await cache.put(xmlKey, xmlPath);
  if (haveRef) await cache.put(midiKey, refMidi);
  return renderMusicXml({
    ...opts,
    source: opts.source ?? 'from MuseScore master',
    xmlPath,
    referenceMidi: haveRef ? refMidi : null,
    warnings,
    reused,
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
 * @param {Array<{ from: string, partNumber: number | null, to: string, octave?: number }>} [opts.readAs]
 *   "Read as" transpositions to engrave (planSong), even for a draft.
 * @param {boolean} [opts.readingsOnly]  Engrave only those transpositions: no
 *   score, parts, master or audio (a player asked for one; `midi` is null).
 * @param {string[]} [opts.formats]
 * @param {boolean} [opts.audio]
 * @param {string} [opts.source]        Where the master came from, for the PDF
 *   footer ("from MuseScore master", "from band PDFs (copyist + AI)").
 * @param {(partName: string) => string|undefined} [opts.partSource]  A part's own
 *   footer source ("from band PDFs (copyist + AI)"); default: `opts.source`.
 * @param {string} [opts.renderDate]    Date stamp printed on the PDFs (renderStamp).
 * @param {string[]} [opts.warnings]     Warnings collected so far.
 * @param {Record<string,string>} [opts.versions]
 * @param {import('./build-cache.js').BuildCache} [opts.cache]  Reuse unchanged steps.
 * @param {boolean} [opts.force]        Redo every step (still fills the cache).
 * @param {string[]} [opts.reused]      Skips reported so far (report.reused).
 * @param {(msg: string) => void} [opts.log]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {Promise<PipelineResult>}
 */
export async function renderMusicXml(opts) {
  const { xmlPath, songSlug, workDir } = opts;
  const log = opts.log ?? (() => {});
  const formats = opts.formats ?? Object.keys(LY_FORMATS);
  // A draft (parts: false) still engraves transpositions: they read the draft's
  // own sax line for another instrument and never stand in for a band part.
  const engraves = (p) => !p.scoreOnly && (opts.parts !== false || Boolean(p.transposition));
  const tools = toolPaths(opts.env);
  const warnings = opts.warnings ?? [];
  const cache = opts.cache ?? noCache;
  const reused = opts.reused ?? [];
  const lookup = (key) => (opts.force ? Promise.resolve(null) : cache.get(key));
  await mkdir(workDir, { recursive: true });

  const xml = await readFile(xmlPath, 'utf8');
  const parts = readParts(xml);
  const title = opts.title || readTitle(xml) || songSlug;

  // musicxml2ly (absolute pitches, so drum notes map by staff position).
  log('Converting MusicXML to LilyPond');
  // Cue notes are tagged first: musicxml2ly would otherwise drop the fact.
  const markedPath = join(workDir, 'marked.musicxml');
  // Rests are made writable too: musicxml2ly crashes on odd-length typeless ones.
  // A master holding several songs: bars renumbered straight through, each
  // song's start marked after conversion (sections.js).
  const songs = songSections(xml);
  if (songs.sections.length) log(`${songs.sections.length} songs in this score: ${songs.sections.map((s) => s.title ?? 'untitled').join(', ')}`);
  await writeFile(markedPath, markCues(fixRests(systemWords(songs.xml))));
  const convertedPath = join(workDir, 'converted.ly');
  await run(tools.musicxml2ly, ['--absolute', '--midi', '-o', convertedPath, markedPath]);
  const src = { ...planSong(markSections(await readFile(convertedPath, 'utf8'), songs.sections, songs.short, songs.bars), parts, { altoHorn: Boolean(opts.altoHorn) && opts.parts !== false && !opts.readingsOnly, readAs: opts.readAs ?? [] }), swing: readSwing(xml) };
  log(`Planned ${src.parts.length} parts${src.swing ? ` (swing ${src.swing.first}:${src.swing.second})` : ''}`);
  const scoreOnly = src.parts.filter((p) => p.scoreOnly).map((p) => p.name);
  if (scoreOnly.length) log(`Not band instruments — in the score and audio only, no part: ${scoreOnly.join(', ')}`);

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
  const partNote = (name) => {
    const own = opts.partSource?.(name);
    return own ? sourceNote(lilypondVersion, own) : note;
  };
  const scoreSource = fullScoreLy(src, title);
  const only = Boolean(opts.readingsOnly);
  const jobs = [
    ...(only ? [] : [{ base: `${songSlug}-score-letter`, source: scoreSource, kind: 'score', format: 'letter', part: 'Full score', note }]),
    ...src.parts.filter((p) => (only ? Boolean(p.transposition) : engraves(p))).flatMap((p) =>
      formats.map((f) => ({
        base: `${songSlug}-${p.slug}-${f}`,
        source: partLy(src, p, title, f),
        // The fit search's sources, one per staff size, smallest first.
        sizes: LY_FORMATS[f].ladder.map((pt) => ({ pt, source: partLy(src, p, title, f, pt) })),
        kind: 'part',
        format: f,
        part: p.name,
        // A part's footer names where its own notes came from (a derived part:
        // the part it was made from); the full score's covers the whole song.
        note: partNote(p.derivedFrom ?? p.name),
        ...(p.transposition ? { transposition: p.transposition } : {}),
      })),
    ),
  ];
  // A PDF is made again only when its LilyPond source (or the stamp it gets,
  // minus the date) changed; a reused one keeps the date it was rendered.
  const keyed = jobs.map((j) => ({ ...j, key: stepKey('engrave', lilypondVersion, j.sizes ? j.sizes.map((z) => z.source).join('\n%% next size\n') : j.source, { title, part: j.part, format: j.format, note: j.note, fit: FIT_RECIPE }) }));
  const hits = await Promise.all(keyed.map((j) => lookup(j.key)));
  const toMake = keyed.filter((_, i) => !hits[i]);
  const reusedPdfs = jobs.length - toMake.length;
  log(`Engraving ${toMake.length} PDF${toMake.length === 1 ? '' : 's'}${reusedPdfs ? ` (${reusedPdfs} unchanged, reused)` : ''}`);
  const entry = (j, path, wasReused) => ({
    path,
    name: `${j.base}.pdf`,
    kind: j.kind,
    format: j.format,
    ...(j.kind === 'part' ? { part: j.part } : {}),
    ...(j.transposition ? { transposition: j.transposition } : {}),
    ...(wasReused ? { reused: true } : {}),
  });
  keyed.forEach((j, i) => hits[i] && outputs.push(entry(j, hits[i].path, true)));
  // Bar checks: from the Letter PDFs and the score (a Lyre card has the same
  // music). A reused PDF brings back the checks of the run that engraved it.
  const checked = (j) => j.format !== 'lyre';
  const checkKey = (j) => stepKey('engrave-check', j.key);
  const barIssues = [];
  for (const [i, j] of keyed.entries()) {
    if (!hits[i] || !checked(j)) continue;
    const h = await lookup(checkKey(j));
    if (h) barIssues.push(...JSON.parse(await readFile(h.path, 'utf8')));
  }
  if (reusedPdfs) reused.push(`Engraving: ${reusedPdfs} of ${jobs.length} PDFs reused — their LilyPond source has not changed.`);
  await pool(toMake, 3, async (j) => {
    try {
      let stderr = '';
      const fit = await compileFit(tools, workDir, outDir, j);
      const path = fit.path;
      stderr = fit.stderr;
      if (fit.pt) log(`${j.part} (${j.format}): ${fit.pages} page${fit.pages === 1 ? '' : 's'} at staff size ${fit.pt} pt`);
      await stampOutput(path, { title, part: j.part, format: j.format, date: renderDate, note: j.note });
      if (checked(j)) {
        const issues = barProblems(stderr, j.part ?? 'Full score');
        barIssues.push(...issues);
        const checkPath = join(workDir, `${j.base}.checks.json`);
        await writeFile(checkPath, JSON.stringify(issues));
        await cache.put(checkKey(j), checkPath);
      }
      await cache.put(j.key, path);
      outputs.push(entry(j, path, false));
    } catch (err) {
      warnings.push(String(err.message || err));
    }
  });
  if (barIssues.length) {
    log(`Bar check: ${barIssues.length} problem${barIssues.length === 1 ? '' : 's'}`);
    warnings.push(...barIssues);
  }
  const reportParts = src.parts.map((p) => ({
    name: p.name,
    slug: p.slug,
    drums: p.drums,
    ...(p.partOnly ? { partOnly: true } : {}),
    ...(p.scoreOnly ? { scoreOnly: true } : {}),
    ...(p.derivedFrom ? { derivedFrom: p.derivedFrom, moved: p.moved ?? [], outOfRange: p.outOfRange ?? 0 } : {}),
    ...(p.transposition ? { transposition: p.transposition } : {}),
  }));
  if (only) {
    outputs.sort((a, b) => a.name.localeCompare(b.name));
    return { outputs, report: { title, parts: reportParts, checks: null, passed: false, warnings, versions: { ...(opts.versions ?? {}), lilypond: lilypondVersion }, reused }, midi: null, xmlPath };
  }
  if (!outputs.some((o) => o.kind === 'score')) throw new Error(warnings.find((w) => /score-letter/.test(w)) || 'Full score failed');

  // The LilyPond master: the full-score source carries all the music.
  const masterPath = join(outDir, `${songSlug}.ly`);
  await writeFile(masterPath, scoreSource);
  outputs.push({ path: masterPath, name: `${songSlug}.ly`, kind: 'source' });

  // MIDI → fidelity check → MP3.
  let checks = null;
  const audio = await renderAudio({ tools, workDir, outDir, songSlug, midiSource: midiLy(src), lilypondVersion, cache, force: opts.force, reused, warnings, log, mp3: opts.audio !== false });
  if (opts.referenceMidi && (await exists(opts.referenceMidi))) {
    checks = compareMidi(parseMidi(await readFile(opts.referenceMidi)), parseMidi(await readFile(audio.midiPath)));
  }
  if (audio.mp3) outputs.push(audio.mp3);
  // MIDI tracks after the tempo track, one per staff of the full score in
  // order (derived parts are engraved only): what a practice mix picks from.
  const staffNames = src.parts.filter((p) => !p.derivedFrom && !p.partOnly).map((p) => p.name);
  const tracks = midiTrackCount(await readFile(audio.shapedPath)) === staffNames.length + 1 ? staffNames : null;

  const passed = Boolean(checks) && checks.filter((c) => !c.drums).every((c) => c.match >= PASS_THRESHOLD);
  outputs.sort((a, b) => a.name.localeCompare(b.name));
  return {
    outputs,
    report: {
      title,
      parts: reportParts,
      checks,
      passed,
      warnings,
      versions: { ...(opts.versions ?? {}), lilypond: lilypondVersion },
      reused,
    },
    midi: { path: audio.shapedPath, tracks },
    xmlPath,
  };
}

/**
 * Compile the MIDI score, shape it for playback (shape.js) and render the band
 * MP3, each skipped when its inputs are unchanged (the MIDI by its source text,
 * the shaped MIDI by the MIDI's bytes and the shaping settings, the MP3 by the
 * shaped MIDI's bytes, the sound set and the render settings). `midiPath` is
 * LilyPond's exact MIDI (what the fidelity check compares); `shapedPath` is
 * the one that is played and stored for practice mixes.
 *
 * @returns {Promise<{ midiPath: string, shapedPath: string, mp3: PipelineOutput | null }>}
 */
async function renderAudio({ tools, workDir, outDir, songSlug, midiSource, lilypondVersion, cache, force, reused, warnings, log, mp3: wantMp3 = true }) {
  const lookup = (key) => (force ? Promise.resolve(null) : cache.get(key));
  const midiKey = stepKey('midi', lilypondVersion, midiSource);
  const midiHit = await lookup(midiKey);
  let midiPath;
  let midiSha;
  if (midiHit) {
    log('Rendering MIDI: unchanged, reused');
    reused.push('MIDI: reused — the MIDI score has not changed.');
    midiPath = midiHit.path;
    midiSha = midiHit.sha256;
  } else {
    log('Rendering MIDI');
    midiPath = await compile(tools, workDir, 'band', midiSource, 'midi');
    midiSha = (await cache.put(midiKey, midiPath)).sha256;
  }
  const shapeKey = stepKey('shape', midiSha, shapeSettings());
  const shapeHit = await lookup(shapeKey);
  let shapedPath;
  let shapedSha;
  if (shapeHit) {
    reused.push('Shaped MIDI: reused — the MIDI and shaping settings have not changed.');
    shapedPath = shapeHit.path;
    shapedSha = shapeHit.sha256;
  } else {
    log('Shaping MIDI for playback');
    shapedPath = join(workDir, 'band-shaped.midi');
    await writeFile(shapedPath, shapeMidi(await readFile(midiPath)));
    shapedSha = (await cache.put(shapeKey, shapedPath)).sha256;
  }
  if (!wantMp3) return { midiPath, shapedPath, mp3: null };
  const wav = join(workDir, 'band.wav');
  const mp3 = join(outDir, `${songSlug}-band.mp3`);
  try {
    const soundfont = await pickSoundfont(tools.soundfont);
    const mp3Key = stepKey('mp3', shapedSha, await soundfontId(soundfont), renderSettings());
    const mp3Hit = await lookup(mp3Key);
    if (mp3Hit) {
      log('Rendering MP3: unchanged, reused');
      reused.push('Audio: band MP3 reused — the MIDI, sound set and render settings have not changed.');
      return { midiPath, shapedPath, mp3: { path: mp3Hit.path, name: `${songSlug}-band.mp3`, kind: 'audio', reused: true } };
    }
    log('Rendering MP3');
    await run(tools.fluidsynth, fluidsynthArgs(soundfont, shapedPath, wav, await writeSynthConfig(workDir)));
    await run(tools.lame, lameArgs(wavPeak(await readFile(wav)), wav, mp3));
    await cache.put(mp3Key, mp3);
    return { midiPath, shapedPath, mp3: { path: mp3, name: `${songSlug}-band.mp3`, kind: 'audio' } };
  } catch (err) {
    warnings.push(`Audio failed: ${String(err.stderr || err.message).split('\n')[0]}`);
    return { midiPath, shapedPath, mp3: null };
  }
}

/**
 * Re-render a song's audio from its stored LilyPond master (the full-score
 * .ly a build keeps), without reading or engraving anything: for drafts built
 * before the build cache, whose AI-corrected notes live only in that file.
 * Each staff gets its instrument sound; swing and tempo come from the caller.
 *
 * @param {object} opts
 * @param {string} opts.scoreLyPath
 * @param {string} opts.songSlug
 * @param {string} opts.workDir
 * @param {{ first: number, second: number, unit: number }|null} [opts.swing]
 * @param {number|null} [opts.tempo]  Quarter-note BPM when the music sets none.
 * @param {import('./build-cache.js').BuildCache} [opts.cache]
 * @param {boolean} [opts.force]
 * @param {(msg: string) => void} [opts.log]
 * @param {NodeJS.ProcessEnv} [opts.env]
 */
export async function refreshAudioFromLy(opts) {
  const log = opts.log ?? (() => {});
  const tools = toolPaths(opts.env);
  const warnings = [];
  const reused = [];
  await mkdir(opts.workDir, { recursive: true });
  const outDir = join(opts.workDir, 'out');
  await mkdir(outDir, { recursive: true });
  let lilypondVersion = '';
  try {
    lilypondVersion = (await run(tools.lilypond, ['--version'])).stdout.split('\n')[0].trim();
  } catch {
    /* reported as empty */
  }
  const { source, tracks, hasTempo } = midiFromScoreLy(await readFile(opts.scoreLyPath, 'utf8'), { swing: opts.swing ?? null, tempo: opts.tempo ?? null });
  if (!hasTempo && !opts.tempo) warnings.push('No tempo found; LilyPond plays at its default speed.');
  log(`Planned ${tracks.length} staves from the stored LilyPond master${opts.swing ? ` (swing ${opts.swing.first}:${opts.swing.second})` : ''}`);
  const audio = await renderAudio({ tools, workDir: opts.workDir, outDir, songSlug: opts.songSlug, midiSource: source, lilypondVersion, cache: opts.cache ?? noCache, force: opts.force, reused, warnings, log });
  const ok = midiTrackCount(await readFile(audio.shapedPath)) === tracks.length + 1;
  return { mp3: audio.mp3, midi: { path: audio.shapedPath, tracks: ok ? tracks : null }, warnings, reused, lilypondVersion };
}

/** Number of MTrk chunks in a Standard MIDI File. */
export function midiTrackCount(buf) {
  let n = 0;
  for (let off = 14; off + 8 <= buf.length; off += 8 + buf.readUInt32BE(off + 4)) if (buf.toString('ascii', off, off + 4) === 'MTrk') n += 1;
  return n;
}

/** The render settings, as text: part of every audio cache key. */
export function renderSettings() {
  return [...fluidsynthArgs('SF', 'MIDI', 'WAV', 'CFG'), '|', SYNTH_COMMANDS.trim(), '|', ...lameArgs(1, 'WAV', 'MP3')].join(' ');
}

/** A sound set's identity for cache keys (path + size: the packages never edit in place). */
export async function soundfontId(path) {
  try {
    return `${path}:${(await stat(path)).size}`;
  } catch {
    return path;
  }
}
