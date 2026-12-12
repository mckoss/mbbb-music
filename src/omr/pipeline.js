// Build a master score for a PDF-only song (PLAN.md "PDF -> Notation"):
//
//   each part PDF ──copyist (reads the engraving's vectors)──▶ MusicXML, checked
//     against the printed system numbers (checkStructure)
//   or, when copyist refuses the PDF, fails that check, or an admin picks it:
//     ──Audiveris OMR──▶ MusicXML ──repairMeasures (printed system numbers)──▶ correct bar counts
//     ──prepPart──▶ named, transposing, with a MIDI sound
//   all parts ──mergeParts──▶ one score ──renderMusicXml──▶ full score, .ly, band MP3
//
// The optional AI pass (correct.js) then checks every page against its image.
// The result is a draft, reported with every repair and gap, and it does not
// replace the band's own part PDFs. Drum parts are skipped — OMR can't
// read one-line percussion staves.

import { execFile } from 'node:child_process';

import { abortSignal, BuildStopped, stopped, throwIfStopped } from '../lilypond/abort.js';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { pdfPageText } from './pdf-text.js';
import { splitCombined } from './split-parts.js';
import { SCORE_ORDER } from './select-parts.js';
import { addSwing, markingFromPages, markingFromXml, SWING_2_1 } from './swing.js';
import { systemStartNumbers, repairMeasures, prepPart, mergeParts } from './score.js';
import { AI_MERGE, AI_RECIPE, correctPart } from './correct.js';
import { checkStructure, copyistAvailable, CopyistRefused, COPYIST_SNAPSHOT, readWithCopyist } from './copyist.js';
import { renderMusicXml } from '../lilypond/pipeline.js';
import { hashFile, hashOf, noCache, stepKey } from '../lilypond/build-cache.js';

const execFileP = promisify(execFile);

export function omrTools(env = process.env) {
  return { audiveris: env.AUDIVERIS_BIN || '/opt/audiveris/bin/Audiveris', unzip: env.UNZIP_BIN || 'unzip' };
}

/** Read the MusicXML document out of a compressed .mxl. */
async function readMxl(tools, mxlPath) {
  const { stdout: list } = await execFileP(tools.unzip, ['-Z1', mxlPath], { signal: abortSignal() });
  const entry = list.split('\n').map((l) => l.trim()).find((l) => /\.(xml|musicxml)$/i.test(l) && !l.startsWith('META-INF/'));
  if (!entry) throw new Error('No MusicXML inside the OMR output');
  const { stdout } = await execFileP(tools.unzip, ['-p', mxlPath, entry], { maxBuffer: 64 * 1024 * 1024, signal: abortSignal() });
  return stdout;
}

/**
 * Run Audiveris on one PDF; resolves to its MusicXML text.
 *
 * @returns {Promise<{ xml: string, movements: number }>}
 */
async function omrPdf(tools, pdfPath, outDir) {
  await mkdir(outDir, { recursive: true });
  try {
    await execFileP(tools.audiveris, ['-batch', '-export', '-output', outDir, '--', pdfPath], {
      timeout: 15 * 60 * 1000,
      maxBuffer: 64 * 1024 * 1024,
      signal: abortSignal(),
    });
  } catch {
    throwIfStopped();
    // Audiveris exits non-zero when some pages fail but may still export; the
    // .mxl check below decides.
  }
  const mxls = (await readdir(outDir)).filter((f) => f.endsWith('.mxl')).sort();
  if (!mxls.length) throw new Error('OMR could not read this PDF');
  return { xml: await readMxl(tools, join(outDir, mxls[0])), movements: mxls.length };
}

/**
 * @typedef {Object} PdfPart
 * @property {string} pdfPath
 * @property {string} name             Display name, e.g. "Trumpet 1"
 * @property {string|null} [instrumentSlug]
 * @property {string|null} [key]       Written key (bflat, eflat, f, c)
 * @property {number|null} [partNumber]
 * @property {string|null} [fileName]  The PDF's own name, for the build report.
 */

/**
 * @param {object} opts
 * @param {PdfPart[]} opts.parts
 * @param {{ pdfPath: string, name: string }[]} [opts.combined]  Other band PDFs (full
 *   scores) that may hold several players' parts; any that do are cut into them.
 * @param {string} opts.songSlug
 * @param {string} opts.title
 * @param {number|null} [opts.tempo]   Quarter-note BPM when the PDFs carry none.
 * @param {string} opts.workDir
 * @param {{ client: object, onUsage?: (delta: { calls: number, inputTokens: number, outputTokens: number, cost: number }) => void }|null} [opts.ai]
 *   Run the AI correction pass with this Anthropic client; onUsage hears every call's usage.
 * @param {import('../lilypond/build-cache.js').BuildCache} [opts.cache]  Reuse a part's
 *   OMR reading (and AI corrections) while its PDF is unchanged, and every
 *   unchanged LilyPond step.
 * @param {string} [opts.renderDate]  Date stamp printed on the PDFs (renderStamp).
 * @param {Array<{ from: string, partNumber: number | null, to: string, octave?: number }>} [opts.readAs]  "Read as" transpositions to engrave too.
 * @param {boolean} [opts.force]  Read every PDF (and run the AI) again.
 * @param {'auto'|'audiveris'} [opts.reader]  auto (default): copyist first, Audiveris
 *   when copyist can't read a PDF well; audiveris: an admin's override for this song.
 * @param {(msg: string) => void} [opts.log]
 * @param {NodeJS.ProcessEnv} [opts.env]
 */
export async function buildFromPdfs(opts) {
  const log = opts.log ?? (() => {});
  const tools = omrTools(opts.env);
  await mkdir(opts.workDir, { recursive: true });
  const warnings = [];
  const omr = [];
  const prepped = [];
  const ai = opts.ai ? { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0 } : null;
  /** @type {{ part: string, style: 'swing'|'straight', text: string }[]} */
  const markings = [];
  const cache = opts.cache ?? noCache;
  const lookup = (key) => (opts.force ? Promise.resolve(null) : cache.get(key));
  const readJson = async (hit) => JSON.parse(await readFile(hit.path, 'utf8'));
  const putJson = async (key, path, value) => {
    await writeFile(path, JSON.stringify(value));
    await cache.put(key, path);
  };
  let reusedReads = 0;
  const reader = opts.reader === 'audiveris' ? 'audiveris' : 'auto';
  const haveCopyist = reader === 'auto' && (await copyistAvailable(opts.env));
  if (reader === 'auto' && !haveCopyist) warnings.push('copyist is not installed on this server (COPYIST_BIN); every part was read with Audiveris.');
  let reusedAi = 0;
  let reusedAiPages = 0;

  // A combined PDF (a conductor's score, then every player's part) is cut into
  // its parts first, so each is read on its own.
  const split = await splitCombined(opts.parts, opts.combined ?? [], {
    workDir: join(opts.workDir, 'split'),
    order: SCORE_ORDER,
    readPages: pdfPageText,
    log,
  });
  warnings.push(...split.notes);
  const parts = split.parts;
  if (!parts.length) throw new Error('None of the song\'s PDFs holds a part the band plays.');

  for (const [i, part] of parts.entries()) {
    throwIfStopped();
    const which = `Part ${i + 1} of ${parts.length} — ${part.name}`;
    if (part.instrumentSlug === 'drums') {
      log(`${which}: skipped (drum parts can't be read yet)`);
      omr.push({ part: part.name, skipped: 'drums', bars: 0, notes: ['Skipped: OMR cannot read drum parts yet.'] });
      continue;
    }
    const dir = join(opts.workDir, `part${i + 1}`);
    await mkdir(dir, { recursive: true });
    const pdf = join(dir, 'part.pdf'); // Audiveris needs the .pdf extension
    await copyFile(part.pdfPath, pdf);
    try {
      // The reading (with its bar repair) depends only on the PDF's bytes and
      // the reader: copyist's key covers its fallback to Audiveris too.
      const pdfSha = await hashFile(pdf);
      const omrKey = haveCopyist ? stepKey('read', 'copyist', COPYIST_SNAPSHOT, pdfSha) : stepKey('omr', pdfSha);
      const omrHit = await lookup(omrKey);
      const pages = await pdfPageText(pdf);
      /** @type {{ raw: string, xml: string, notes: string[], reader?: 'copyist'|'audiveris', flagged?: number }} */
      let read;
      if (omrHit) {
        log(`${which}: PDF unchanged, reusing its notes`);
        read = await readJson(omrHit);
        reusedReads += 1;
      } else {
        log(`${which}: reading the notes from its PDF`);
        const printed = systemStartNumbers(pages);
        /** Why copyist's reading wasn't used (null when it was). */
        let fallback = null;
        read = null;
        if (haveCopyist) {
          try {
            const c = await readWithCopyist(pdf, dir, opts.env);
            const s = checkStructure(c.xml, printed);
            if (s.ok) {
              const flagged = c.info.questions;
              // copyist can list a doubtful bar more than once.
              c.info.questionBars = [...new Set(c.info.questionBars)];
              read = {
                raw: c.xml,
                xml: s.xml,
                reader: 'copyist',
                flagged,
                notes: [
                  `Read by copyist from the PDF's engraving: ${c.info.bars} bars${flagged ? `; ${flagged} bar${flagged === 1 ? '' : 's'} it was unsure of (${c.info.questionBars.slice(0, 12).join(', ')}${c.info.questionBars.length > 12 ? ', …' : ''})` : ''}.`,
                  ...c.info.notices.map((n) => `copyist: ${n}.`),
                  ...s.notes,
                ],
              };
              log(`${part.name}: copyist read ${c.info.bars} bars${flagged ? `, ${flagged} unsure` : ''}`);
            } else {
              fallback = `its reading didn't match the printed bar numbers (${s.reason})`;
            }
          } catch (err) {
            if (err instanceof BuildStopped || stopped()) throw new BuildStopped();
            fallback = err instanceof CopyistRefused ? `it could not read this PDF (${err.message})` : `it failed (${err instanceof Error ? err.message : err})`;
          }
          if (fallback) log(`${part.name}: copyist ${fallback.replace(/^its /, '')} — reading with Audiveris instead`);
        }
        if (!read) {
          const { xml: raw, movements } = await omrPdf(tools, pdf, join(dir, 'omr'));
          const fixed = repairMeasures(raw, printed);
          read = {
            raw,
            xml: fixed.xml,
            reader: 'audiveris',
            notes: [
              ...(fallback ? [`Read by Audiveris: copyist was not used because ${fallback}.`] : reader === 'audiveris' ? ['Read by Audiveris (chosen for this song by an admin).'] : ['Read by Audiveris.']),
              ...(movements > 1 ? [`OMR split the PDF into ${movements} pieces; only the first was used.`] : []),
              ...fixed.notes,
            ],
          };
        }
        await putJson(omrKey, join(dir, 'omr.json'), read);
      }
      const xml = read.raw;
      const fixed = { xml: read.xml };
      const notes = [...(part.origin ? [part.origin] : []), ...read.notes];
      // The style marking ("Swing", "Straight 8ths"): text layer first, then the
      // words OMR read from a scan.
      const marking = markingFromPages(pages, opts.title) ?? markingFromXml(xml, opts.title);
      if (marking) {
        markings.push({ part: part.name, ...marking });
        notes.push(`Style marking "${marking.text}" (${marking.style === 'swing' ? 'the audio swings' : 'played straight'}).`);
      }
      let partXml = fixed.xml;
      /** @type {import('./correct.js').AiBarChange[]|undefined} */
      let aiChanges;
      if (opts.ai && ai) {
        // The AI's corrections depend on the page images (the PDF), the reading it
        // checks, how the model is asked (AI_RECIPE: model, effort, prompt …) and how
        // its answers are merged (AI_MERGE).
        // 'pages-2': pages come from the printed bar numbers when the reading marks
        // none. Page answers keep their own keys, so nothing already paid is re-asked.
        const aiKey = stepKey('ai', pdfSha, AI_RECIPE, `merge${AI_MERGE}`, hashOf(partXml), 'pages-2');
        const aiHit = await lookup(aiKey);
        if (aiHit) {
          const c = await readJson(aiHit);
          log(`${part.name}: AI corrections reused (PDF and reading unchanged)`);
          partXml = c.xml;
          notes.push(...c.notes);
          aiChanges = c.changes;
          reusedAi += 1;
        } else {
          // Each page's answer is kept as it arrives, so a build stopped part-way
          // through this part resumes at the next page without paying again.
          const pageCache = {
            get: async (/** @type {string} */ k) => {
              const h = await lookup(k);
              return h ? readJson(h) : null;
            },
            put: (/** @type {string} */ k, /** @type {unknown} */ v) => putJson(k, join(dir, `ai-page-${k.slice(-16)}.json`), v),
          };
          const c = await correctPart({ xml: partXml, pdfPath: pdf, partName: part.name, client: opts.ai.client, log, onUsage: opts.ai.onUsage, pageCache });
          reusedAiPages += c.reusedPages;
          partXml = c.xml;
          notes.push(...c.notes);
          aiChanges = c.changes;
          for (const k of Object.keys(ai)) ai[k] += c.usage[k];
          // A part the AI couldn't check is asked again next time, not remembered.
          if (!c.skipped) await putJson(aiKey, join(dir, 'ai.json'), { xml: c.xml, notes: c.notes, changes: c.changes });
        }
      }
      const p = prepPart(partXml, { id: `P${prepped.length + 1}`, name: part.name, instrumentSlug: part.instrumentSlug, key: part.key, keepLyrics: read.reader === 'copyist' });
      prepped.push(p);
      omr.push({ part: part.name, bars: p.measures.length, notes, reader: read.reader ?? 'audiveris', ...(read.flagged != null ? { flagged: read.flagged } : {}), ...(aiChanges ? { aiChanges } : {}) });
    } catch (err) {
      if (err instanceof BuildStopped || stopped()) throw new BuildStopped();
      omr.push({ part: part.name, failed: true, bars: 0, notes: [String(err instanceof Error ? err.message : err)] });
    }
  }
  if (!prepped.length) throw new Error('OMR could not read any part of this song.');

  const merged = mergeParts(prepped, { title: opts.title, tempo: opts.tempo ?? null });
  // Swing when the parts are marked so (the first part with a marking decides).
  if (markings[0]?.style === 'swing') {
    merged.xml = addSwing(merged.xml, SWING_2_1);
    log(`Swing: ${markings[0].part} is marked "${markings[0].text}", so the audio swings 2:1`);
  }
  for (const n of merged.notes) warnings.push(n);
  const bars = prepped.map((p) => p.measures.length);
  if (new Set(bars).size > 1) warnings.push(`Parts read with different lengths (${Math.min(...bars)}–${Math.max(...bars)} bars); audio may drift where they differ.`);
  if (!opts.tempo && !merged.xml.includes('<sound tempo=')) warnings.push('No tempo found; LilyPond plays at its default speed.');
  const xmlPath = join(opts.workDir, 'merged.musicxml');
  await writeFile(xmlPath, merged.xml);

  const reused = [];
  const read = omr.filter((o) => !o.skipped).length;
  if (reusedReads) reused.push(`Reading notes: ${reusedReads} of ${read} part PDFs reused — those PDFs have not changed, so they were not read again.`);
  if (reusedAi) reused.push(`AI corrections: reused for ${reusedAi} part${reusedAi === 1 ? '' : 's'} — PDF and reading unchanged, so no AI calls were made for ${reusedAi === 1 ? 'it' : 'them'}.`);
  if (reusedAiPages) reused.push(`AI pages: ${reusedAiPages} page answer${reusedAiPages === 1 ? '' : 's'} reused from an earlier build that stopped part-way — not paid for again.`);
  const { outputs, report, midi } = await renderMusicXml({
    xmlPath,
    cache,
    force: opts.force,
    reused,
    songSlug: opts.songSlug,
    title: opts.title,
    workDir: join(opts.workDir, 'render'),
    // The full score names every reader the song used; each part names only its own.
    source: readerNote(omr, Boolean(opts.ai && ai)),
    partSource: (name) => {
      const o = omr.find((x) => x.part === name && !x.skipped && !x.failed);
      return o ? readerNote([o], Boolean(opts.ai && ai)) : undefined;
    },
    renderDate: opts.renderDate,
    readAs: opts.readAs,
    // Parts are engraved for comparison against the band's PDFs; the catalog
    // keeps them as draft parts, out of players' part pickers.
    warnings,
    log,
    env: opts.env,
  });
  return { outputs, midi, xmlPath, report: { ...report, origin: 'omr', omr, ...(ai ? { ai: { model: 'claude-opus-5-5', ...ai } } : {}) } };
}

/**
 * The footer's source note for a draft: which readers' notes it holds, in the
 * order copyist, Audiveris, then "+ AI" — "from band PDFs (copyist + AI)".
 * @param {{ reader?: string, skipped?: unknown, failed?: unknown }[]} omr
 */
export function readerNote(omr, ai) {
  const used = new Set(omr.filter((o) => !o.skipped && !o.failed).map((o) => o.reader ?? 'audiveris'));
  const names = [used.has('copyist') && 'copyist', used.has('audiveris') && 'Audiveris', ai && 'AI'].filter(Boolean);
  return names.length ? `from band PDFs (${names.join(' + ')})` : 'from band PDFs';
}
