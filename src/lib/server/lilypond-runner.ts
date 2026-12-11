// Admin-only LilyPond build queue. Songs are converted one at a time inside the
// web server (so outputs land on the same data volume the app serves). State is
// in-memory per process — fine for the single Railway instance; finished builds
// are durable in data/lilypond/state.json.

import { createHash, randomUUID } from 'node:crypto';

import Anthropic from '@anthropic-ai/sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withAbort } from '../../lilypond/abort.js';
import { convertMscz, refreshAudioFromLy } from '../../lilypond/pipeline.js';
import { renderStamp } from '../../scores/stamp.js';
export { validTimeZone } from '../../scores/stamp.js';
import { pdfPageText } from '../../omr/pdf-text.js';
import { markingFromPages, SWING_2_1 } from '../../omr/swing.js';
import { getBuildCache } from './build-cache.js';
import { needsAltoHorn } from '../../lilypond/derive.js';
import { buildFromPdfs } from '../../omr/pipeline.js';
import { combinedPdfs, selectPdfParts } from '../../omr/select-parts.js';
import { casPath, getCatalog } from './library.js';
import { readState, recordBuild, removeBuild, storeBlob, type LilypondBuild, type LilypondOutput, type OmrPartReport } from './lilypond-store.js';
import { filesOf, saveBuildHistory } from './build-history.js';
import { addUsage, emptyUsage, type AiUsage } from '$lib/ai-spend';
import { readingsOf } from './read-as.js';

export interface JobLine {
  t: number;
  msg: string;
}

export interface Job {
  /** Also the build-history entry id. */
  id: string;
  slug: string;
  title: string;
  requestedBy: string | null;
  status: 'queued' | 'running' | 'done' | 'failed' | 'stopped';
  /** Who pressed Stop (while it stops, and after). */
  stoppedBy: string | null;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  lines: JobLine[];
  outputs: number;
  passed: boolean | null;
  kind: 'mscz' | 'pdf';
  /** Run the AI correction pass (PDF-only songs; needs ANTHROPIC_API_KEY). */
  ai: boolean;
  /** AI spend so far (live, updated after every model call); null without AI. */
  aiUsage: AiUsage | null;
  /** Redo every step, ignoring unchanged inputs. */
  force: boolean;
  /** Steps skipped because their inputs had not changed, in words. */
  reused: string[];
  /** PDF songs: copyist first with Audiveris as fallback (auto), or Audiveris only (an admin's override). */
  reader: 'auto' | 'audiveris';
  /** The requesting admin's time zone (from their browser), for the printed render date. */
  timeZone: string | null;
}

/** True when the server can run the AI correction pass. */
export function aiAvailable(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

const MAX_RECENT = 30;
const MAX_LINES = 60;

const jobs: Job[] = []; // newest last
/** The running job's stop switch, by job id. */
const controllers = new Map<string, AbortController>();
let working = false;

export function getJobs(): Job[] {
  return jobs.slice(-MAX_RECENT);
}

type Plan =
  | { kind: 'mscz'; tune: { slug: string; title: string }; masterSha: string }
  | {
      kind: 'pdf';
      tune: { slug: string; title: string };
      parts: ReturnType<typeof selectPdfParts>;
      combined: ReturnType<typeof combinedPdfs>;
      sourceHash: string;
    };

/**
 * How a song can be built: from its MuseScore master, or — for a PDF-only song —
 * a draft master read from its part PDFs by OMR. Null when neither is possible.
 */
function planFor(slug: string): Plan | null {
  const tune = getCatalog().tunes.find((t) => t.slug === slug);
  if (!tune) return null;
  const master = tune.musescore?.find((m) => m.sha256);
  if (master?.sha256) return { kind: 'mscz', tune, masterSha: master.sha256 };
  // Part PDFs, plus any full score that may be a combined score-and-parts PDF
  // (the build cuts those into their parts).
  const parts = selectPdfParts(tune);
  const combined = combinedPdfs(tune);
  if (!parts.length && !combined.length) return null;
  const sourceHash = createHash('sha256')
    .update([...parts, ...combined].map((p) => p.sha256).join(','))
    .digest('hex');
  return { kind: 'pdf', tune, parts, combined, sourceHash };
}

/**
 * Queue songs for a LilyPond build (skipping ones already queued or running).
 * Returns the slugs actually queued and those with nothing to build from.
 */
export function enqueue(slugs: string[], requestedBy: string | null, opts: { ai?: boolean; force?: boolean; reader?: 'auto' | 'audiveris'; timeZone?: string | null } = {}): { queued: string[]; skipped: string[] } {
  const queued: string[] = [];
  const skipped: string[] = [];
  for (const slug of [...new Set(slugs)]) {
    const c = planFor(slug);
    if (!c) {
      skipped.push(slug);
      continue;
    }
    if (jobs.some((j) => j.slug === slug && (j.status === 'queued' || j.status === 'running'))) continue;
    const ai = Boolean(opts.ai) && c.kind === 'pdf' && aiAvailable();
    jobs.push({
      id: randomUUID(),
      slug,
      title: c.tune.title,
      requestedBy,
      status: 'queued',
      queuedAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      error: null,
      lines: [],
      outputs: 0,
      passed: null,
      kind: c.kind,
      ai,
      aiUsage: ai ? emptyUsage() : null,
      force: Boolean(opts.force),
      reused: [],
      stoppedBy: null,
      // Unless asked, keep the reader the song's last build used (an override sticks).
      reader: opts.reader ?? (readState().songs[slug]?.reader === 'audiveris' ? 'audiveris' : 'auto'),
      timeZone: opts.timeZone ?? null,
    });
    queued.push(slug);
  }
  while (jobs.length > MAX_RECENT * 2) {
    const i = jobs.findIndex((j) => j.status === 'done' || j.status === 'failed' || j.status === 'stopped');
    if (i < 0) break;
    jobs.splice(i, 1);
  }
  void work();
  return { queued, skipped };
}

/**
 * Stop a song's queued or running build. A running build's tool is killed and
 * its AI call cancelled; the song keeps its previous build, and every step that
 * finished stays in the build cache, so the next build continues from there.
 * Returns false when the song has no queued or running build.
 */
export function stop(slug: string, by: string | null): boolean {
  const job = jobs.find((j) => j.slug === slug && (j.status === 'queued' || j.status === 'running'));
  if (!job) return false;
  job.stoppedBy = by;
  if (job.status === 'queued') {
    job.status = 'stopped';
    job.finishedAt = Date.now();
    job.lines.push({ t: Date.now(), msg: `Removed from the queue by ${by ?? 'an admin'}` });
    saveBuildHistory(historyEntry(job));
    return true;
  }
  job.lines.push({ t: Date.now(), msg: `Stopping (requested by ${by ?? 'an admin'})…` });
  controllers.get(job.id)?.abort();
  return true;
}

/** Every song with a MuseScore master. */
export function allConvertibleSlugs(): string[] {
  return getCatalog()
    .tunes.filter((t) => t.musescore?.some((m) => m.sha256))
    .map((t) => t.slug);
}

/** Take a song's LilyPond outputs out of the library. */
export function revert(slug: string): boolean {
  return removeBuild(slug);
}

async function runJob(job: Job) {
  const plan = planFor(job.slug);
  if (!plan) throw new Error('This song has nothing to build from (no MuseScore master or part PDFs).');
  const say = (msg: string) => {
    job.lines.push({ t: Date.now(), msg });
    if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES);
  };
  const tune = plan.tune as { slug: string; title: string; displaySlug?: string; tempo?: { bpm?: number } };
  const songSlug = tune.displaySlug || job.slug;
  const workDir = await mkdtemp(join(tmpdir(), 'mbbb-lilypond-'));
  const cache = getBuildCache();
  const prev = readState().songs[job.slug] as LilypondBuild | undefined;
  try {
    // An AI draft made before the build cache keeps its corrected notes only in
    // its LilyPond master: unless forced, re-render just its audio from that.
    const legacyLy = prev?.outputs.find((o) => o.kind === 'source' && o.name.endsWith('.ly'));
    if (plan.kind === 'pdf' && !job.force && legacyLy && prev?.origin === 'omr' && !prev.musicxmlSha256 && (prev.notesFromLy || (prev.report.ai?.calls ?? 0) > 0)) {
      await refreshLegacyDraft(job, plan, prev, legacyLy, workDir, say);
      return;
    }
    const result =
      plan.kind === 'mscz'
        ? await convertMscz({
            input: casPath(plan.masterSha),
            songSlug,
            title: tune.title,
            workDir: join(workDir, 'build'),
            altoHorn: needsAltoHorn(plan.tune as Parameters<typeof needsAltoHorn>[0]),
            // The "read as" transpositions players asked for come along on a rebuild.
            readAs: readingsOf(prev),
            cache,
            force: job.force,
            reused: job.reused,
            renderDate: renderStamp(new Date(), job.timeZone),
            log: say,
          })
        : await buildFromPdfs({
            parts: plan.parts.map((p) => ({
              pdfPath: casPath(p.sha256),
              name: p.name,
              instrumentSlug: p.instrumentSlug,
              key: p.key,
              partNumber: p.partNumber,
              fileName: p.fileName,
            })),
            combined: plan.combined.map((c) => ({ pdfPath: casPath(c.sha256), name: c.fileName ?? 'the full score' })),
            songSlug,
            title: tune.title,
            tempo: tune.tempo?.bpm ?? null,
            workDir: join(workDir, 'build'),
            cache,
            force: job.force,
            reader: job.reader,
            readAs: readingsOf(prev),
            renderDate: renderStamp(new Date(), job.timeZone),
            // The SDK reads ANTHROPIC_API_KEY from the environment (Railway variable).
            ai: job.ai
              ? {
                  client: new Anthropic(),
                  onUsage: (delta: Partial<AiUsage>) => {
                    job.aiUsage = addUsage(job.aiUsage ?? emptyUsage(), delta);
                    saveBuildHistory({ id: job.id, aiUsage: job.aiUsage });
                  },
                }
              : null,
            log: say,
          });
    const { outputs, report } = result;
    job.reused = report.reused ?? job.reused;
    say(`Storing ${outputs.length} files`);
    const stored: LilypondOutput[] = [];
    const reusedNames: string[] = [];
    for (const o of outputs) {
      const { sha256, size } = await storeBlob(o.path);
      if ((o as { reused?: boolean }).reused) reusedNames.push(o.name);
      stored.push({ sha256, size, name: o.name, kind: o.kind, ...(o.format ? { format: o.format } : {}), ...(o.part ? { part: o.part } : {}),
        ...(o.transposition ? { transposition: o.transposition } : {}),
      });
    }
    const xml = await storeBlob(result.xmlPath);
    const midi = await storeBlob(result.midi.path);
    recordBuild(job.slug, {
      title: tune.title,
      origin: plan.kind === 'mscz' ? 'mscz' : 'omr',
      builtAt: new Date().toISOString(),
      builtBy: job.requestedBy,
      masterSha256: plan.kind === 'mscz' ? plan.masterSha : plan.sourceHash,
      outputs: stored,
      report,
      musicxmlSha256: xml.sha256,
      audio: { midiSha256: midi.sha256, tracks: result.midi.tracks },
      ...(plan.kind === 'pdf' && job.reader === 'audiveris' ? { reader: 'audiveris' as const } : {}),
    });
    job.outputs = stored.length;
    const review = (report as { omr?: OmrPartReport[] }).omr;
    saveBuildHistory({ id: job.id, files: filesOf(stored, reusedNames), reused: job.reused, ...(review ? { review } : {}) });
    job.passed = report.passed;
    for (const w of report.warnings) say(`Warning: ${w}`);
    const aiCost = (report as { ai?: { cost: number } }).ai?.cost;
    if (aiCost != null) say(`AI correction cost $${aiCost.toFixed(2)}.`);
    if (job.reused.length) say(`Reused unchanged work: ${job.reused.length} step${job.reused.length === 1 ? '' : 's'} skipped (see the history).`);
    if (plan.kind === 'pdf') say('Done — draft master built from the part PDFs; see the report for what OMR fixed or missed.');
    else say(report.passed ? 'Done — every pitched part matches the MuseScore master.' : 'Done — some parts differ from the MuseScore master; see the report.');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Re-render an older AI draft's audio from its stored LilyPond master, keeping
 * its AI-corrected notes and every PDF (no OMR, no AI): instrument sounds, the
 * swing its part PDFs are marked with, and the song's tempo.
 */
async function refreshLegacyDraft(
  job: Job,
  plan: Extract<Plan, { kind: 'pdf' }>,
  prev: LilypondBuild,
  ly: LilypondOutput,
  workDir: string,
  say: (msg: string) => void,
) {
  const tune = plan.tune as { slug: string; title: string; displaySlug?: string; tempo?: { bpm?: number } };
  const songSlug = tune.displaySlug || job.slug;
  const builtOn = prev.builtAt.slice(0, 10);
  say(`Keeping the AI-corrected notes and PDFs from the build of ${builtOn}; re-rendering only the audio`);
  let marking: { part: string; style: 'swing' | 'straight'; text: string } | null = null;
  for (const p of plan.parts) {
    if (marking) break;
    try {
      const m = markingFromPages(await pdfPageText(casPath(p.sha256)), tune.title);
      if (m) marking = { part: p.name, ...m };
    } catch {
      /* unreadable text layer: no marking */
    }
  }
  if (marking?.style === 'swing') say(`Swing: ${marking.part} is marked "${marking.text}", so the audio swings 2:1`);
  const r = await refreshAudioFromLy({
    scoreLyPath: casPath(ly.sha256),
    songSlug,
    workDir: join(workDir, 'audio'),
    swing: marking?.style === 'swing' ? SWING_2_1 : null,
    tempo: tune.tempo?.bpm ?? null,
    cache: getBuildCache(),
    log: say,
  });
  const reused = [
    `Notes and PDFs: kept from the build of ${builtOn} — this AI draft was made before the build cache, so its corrected notes exist only in its LilyPond master. No OMR or AI ran; only the audio was made again. Force a full rebuild to read the PDFs again.`,
    ...r.reused,
  ];
  job.reused = reused;
  const outputs: LilypondOutput[] = prev.outputs.filter((o) => o.kind !== 'audio');
  const reusedNames = outputs.map((o) => o.name);
  if (r.mp3) {
    const { sha256, size } = await storeBlob(r.mp3.path);
    outputs.push({ sha256, size, name: r.mp3.name, kind: 'audio' });
    if (r.mp3.reused) reusedNames.push(r.mp3.name);
  } else {
    const old = prev.outputs.find((o) => o.kind === 'audio');
    if (old) outputs.push(old);
  }
  outputs.sort((a, b) => a.name.localeCompare(b.name));
  const midi = await storeBlob(r.midi.path);
  recordBuild(job.slug, {
    title: prev.title,
    origin: prev.origin,
    builtAt: new Date().toISOString(),
    builtBy: job.requestedBy,
    masterSha256: prev.masterSha256,
    outputs,
    report: { ...prev.report, warnings: [...prev.report.warnings, ...r.warnings], reused, versions: { ...prev.report.versions, lilypond: r.lilypondVersion || prev.report.versions.lilypond } },
    audio: { midiSha256: midi.sha256, tracks: r.midi.tracks },
    notesFromLy: true,
  });
  job.outputs = outputs.length;
  job.passed = prev.report.passed;
  saveBuildHistory({ id: job.id, files: filesOf(outputs, reusedNames), reused });
  for (const w of r.warnings) say(`Warning: ${w}`);
  say('Done — audio re-rendered; the notes and PDFs are unchanged.');
}

function historyEntry(job: Job) {
  return {
    id: job.id,
    slug: job.slug,
    title: job.title,
    kind: job.kind,
    ai: job.ai,
    requestedBy: job.requestedBy,
    queuedAt: job.queuedAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    status: job.status === 'queued' ? ('running' as const) : job.status,
    error: job.error,
    outputs: job.outputs,
    passed: job.passed,
    aiUsage: job.aiUsage,
    force: job.force,
    reused: job.reused,
    stoppedBy: job.stoppedBy,
  };
}

async function work() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      const job = jobs.find((j) => j.status === 'queued');
      if (!job) break;
      job.status = 'running';
      job.startedAt = Date.now();
      saveBuildHistory(historyEntry(job));
      const ctrl = new AbortController();
      controllers.set(job.id, ctrl);
      try {
        await withAbort(ctrl.signal, () => runJob(job));
        job.status = 'done';
      } catch (err) {
        if (ctrl.signal.aborted) {
          job.status = 'stopped';
          job.lines.push({ t: Date.now(), msg: `Stopped by ${job.stoppedBy ?? 'an admin'}. The song keeps its previous build; finished steps are kept, so the next build continues from there.` });
          continue;
        }
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.lines.push({ t: Date.now(), msg: `Failed: ${job.error}` });
      } finally {
        controllers.delete(job.id);
        job.finishedAt = Date.now();
        saveBuildHistory(historyEntry(job));
      }
    }
  } finally {
    working = false;
  }
}
