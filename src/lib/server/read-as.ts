// "Read as" transpositions, made on demand: a player viewing a LilyPond part
// asks for it on another instrument, and the server re-engraves that part from
// the build's stored MusicXML (no AI, no MuseScore), transposed, in the target's
// clef and at the octave that suits its range (src/lilypond/derive.js). The
// result joins the song's build in state.json, so it shows as a "Read as"
// option for everyone, goes into packets and offline copies, and a rebuild
// engraves it again. One runs at a time; each is in the Processing history.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { READ_AS } from '../../lilypond/derive.js';
import { renderMusicXml } from '../../lilypond/pipeline.js';
import { readerNote } from '../../omr/pipeline.js';
import { renderStamp } from '../../scores/stamp.js';
import { DEFAULT_KEY_BY_SLUG, detectInstrument, detectPartNumbers, instrumentLabel, translatePartName } from '../../sync/instruments.js';
import { instrumentDisplay } from '$lib/format';
import type { ReadAsInfo } from '$lib/read-as';
import { getBuildCache } from './build-cache.js';
import { trackRun } from './build-history.js';
import { casPath } from './library.js';
import { addReadings, readState, storeBlob, type LilypondBuild, type LilypondOutput } from './lilypond-store.js';

export interface ReadingRequest {
  from: string;
  partNumber: number | null;
  to: string;
  /** Octaves up or down from the best-fitting octave (a player's choice). */
  octave?: number;
}

const label = (slug: string) => instrumentDisplay(instrumentLabel(slug) ?? slug, DEFAULT_KEY_BY_SLUG[slug] ?? null);

/** The build's own (not derived) pitched parts of an instrument. */
function sourceParts(build: LilypondBuild, from: string) {
  return build.report.parts.filter((p) => !p.drums && !p.derivedFrom && detectInstrument(translatePartName(p.name))?.slug === from);
}

/** What the part of `from` in this song can be read as. */
export function readAsInfo(slug: string, from: string, partNumber: number | null): ReadAsInfo {
  const none = (why: string): ReadAsInfo => ({ targets: [], why });
  const build = readState().songs[slug];
  if (!build) return none('This song has no LilyPond build to transpose from.');
  if (!build.musicxmlSha256) return none('This song’s LilyPond build is too old to transpose from; an admin needs to rebuild it.');
  const parts = sourceParts(build, from);
  const match = parts.filter((p) => (detectPartNumbers(translatePartName(p.name))[0] ?? null) === partNumber || (partNumber == null && parts.length === 1));
  if (!match.length) return none('This part is not one of the LilyPond build’s own parts, so it can’t be transposed.');
  return { targets: Object.keys(READ_AS).filter((to) => to !== from).map((to) => ({ to, label: label(to) })).sort((a, b) => a.label.localeCompare(b.label)), why: null };
}

const inflight = new Map<string, Promise<void>>();
let queue: Promise<unknown> = Promise.resolve();

/**
 * Make (or remake, at another octave) the transposition a player asked for.
 * Resolves once it is in the song's build; a second request for the same one
 * waits for the first.
 *
 * @throws when the song or part can't be transposed, or engraving fails.
 */
export async function makeReading(slug: string, req: ReadingRequest, by: string | null, timeZone: string | null): Promise<void> {
  const info = readAsInfo(slug, req.from, req.partNumber);
  if (info.why) throw new Error(info.why);
  if (!info.targets.some((t) => t.to === req.to)) throw new Error(`No reading for ${req.to}.`);
  const octave = Math.max(-2, Math.min(2, Math.trunc(Number(req.octave) || 0)));
  const key = JSON.stringify([slug, req.from, req.partNumber, req.to, octave]);
  let job = inflight.get(key);
  if (!job) {
    const run = () => engrave(slug, { ...req, octave }, by, timeZone);
    job = queue.then(run, run);
    queue = job.catch(() => {});
    inflight.set(key, job);
    void job.finally(() => inflight.delete(key)).catch(() => {});
  }
  await job;
}

async function engrave(slug: string, req: Required<ReadingRequest>, by: string | null, timeZone: string | null): Promise<void> {
  const build = readState().songs[slug];
  const xmlSha = build?.musicxmlSha256;
  if (!build || !xmlSha) throw new Error('This song has no LilyPond build to transpose from.');
  const shift = req.octave ? ` (${req.octave > 0 ? 'up' : 'down'} ${Math.abs(req.octave)} octave${Math.abs(req.octave) === 1 ? '' : 's'})` : '';
  const end = trackRun('reading', `Read as: ${build.title} — ${label(req.from)}${req.partNumber ? ` ${req.partNumber}` : ''} for ${label(req.to)}${shift}`, by, slug);
  const workDir = await mkdtemp(join(tmpdir(), 'mbbb-readas-'));
  try {
    // File names follow the build's: "<song>-score-letter.pdf" gives the song's slug.
    const score = build.outputs.find((o) => o.kind === 'score');
    const songSlug = score?.name.replace(/-score-[a-z]+\.pdf$/, '') || slug;
    const omr = build.report.omr ?? [];
    const ai = Boolean(build.report.ai?.calls);
    const result = await renderMusicXml({
      xmlPath: casPath(xmlSha),
      songSlug,
      title: build.title,
      workDir,
      readingsOnly: true,
      readAs: [req],
      cache: getBuildCache(),
      renderDate: renderStamp(new Date(), timeZone),
      source: build.origin === 'omr' ? readerNote(omr, ai) : 'from MuseScore master',
      partSource: (name: string) => {
        const o = omr.find((x) => x.part === name && !x.skipped && !x.failed);
        return o ? readerNote([o], ai) : undefined;
      },
    });
    const made = result.outputs.filter((o: { transposition?: unknown }) => o.transposition);
    if (!made.length) throw new Error(result.report.warnings[0] || 'The transposition could not be engraved.');
    const stored: LilypondOutput[] = [];
    for (const o of made) {
      const { sha256, size } = await storeBlob(o.path);
      stored.push({ sha256, size, name: o.name, kind: 'part', ...(o.format ? { format: o.format } : {}), ...(o.part ? { part: o.part } : {}), transposition: o.transposition });
    }
    if (!addReadings(slug, xmlSha, stored)) throw new Error('The song was rebuilt while this was being made; ask again.');
    end({ files: stored.map((o) => ({ sha256: o.sha256, name: o.name, kind: 'part' as const, format: o.format, part: o.part, size: o.size, readingFor: req.to })) });
  } catch (err) {
    end({ error: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** The readings a build has, to engrave again when the song is rebuilt. */
export function readingsOf(build: LilypondBuild | undefined): ReadingRequest[] {
  const seen = new Map<string, ReadingRequest>();
  for (const o of build?.outputs ?? []) {
    const t = o.transposition;
    if (t) seen.set(`${t.from}:${t.partNumber}:${t.to}`, { from: t.from, partNumber: t.partNumber ?? null, to: t.to, ...(t.octave ? { octave: t.octave } : {}) });
  }
  return [...seen.values()];
}
