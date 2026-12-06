// Admin-only LilyPond build queue. Songs are converted one at a time inside the
// web server (so outputs land on the same data volume the app serves). State is
// in-memory per process — fine for the single Railway instance; finished builds
// are durable in data/lilypond/state.json.

import { createHash, randomUUID } from 'node:crypto';

import Anthropic from '@anthropic-ai/sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { convertMscz } from '../../lilypond/pipeline.js';
import { needsAltoHorn } from '../../lilypond/derive.js';
import { buildFromPdfs } from '../../omr/pipeline.js';
import { selectPdfParts } from '../../omr/select-parts.js';
import { casPath, getCatalog } from './library.js';
import { recordBuild, removeBuild, storeBlob, type LilypondOutput } from './lilypond-store.js';
import { filesOf, saveBuildHistory } from './build-history.js';
import { addUsage, emptyUsage, type AiUsage } from '$lib/ai-spend';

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
  status: 'queued' | 'running' | 'done' | 'failed';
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
}

/** True when the server can run the AI correction pass. */
export function aiAvailable(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

const MAX_RECENT = 30;
const MAX_LINES = 60;

const jobs: Job[] = []; // newest last
let working = false;

export function getJobs(): Job[] {
  return jobs.slice(-MAX_RECENT);
}

type Plan =
  | { kind: 'mscz'; tune: { slug: string; title: string }; masterSha: string }
  | { kind: 'pdf'; tune: { slug: string; title: string }; parts: ReturnType<typeof selectPdfParts>; sourceHash: string };

/**
 * How a song can be built: from its MuseScore master, or — for a PDF-only song —
 * a draft master read from its part PDFs by OMR. Null when neither is possible.
 */
function planFor(slug: string): Plan | null {
  const tune = getCatalog().tunes.find((t) => t.slug === slug);
  if (!tune) return null;
  const master = tune.musescore?.find((m) => m.sha256);
  if (master?.sha256) return { kind: 'mscz', tune, masterSha: master.sha256 };
  const parts = selectPdfParts(tune);
  if (!parts.length) return null;
  const sourceHash = createHash('sha256').update(parts.map((p) => p.sha256).join(',')).digest('hex');
  return { kind: 'pdf', tune, parts, sourceHash };
}

/**
 * Queue songs for a LilyPond build (skipping ones already queued or running).
 * Returns the slugs actually queued and those with nothing to build from.
 */
export function enqueue(slugs: string[], requestedBy: string | null, opts: { ai?: boolean } = {}): { queued: string[]; skipped: string[] } {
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
    });
    queued.push(slug);
  }
  while (jobs.length > MAX_RECENT * 2) {
    const i = jobs.findIndex((j) => j.status === 'done' || j.status === 'failed');
    if (i < 0) break;
    jobs.splice(i, 1);
  }
  void work();
  return { queued, skipped };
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
  try {
    const { outputs, report } =
      plan.kind === 'mscz'
        ? await convertMscz({
            input: casPath(plan.masterSha),
            songSlug,
            title: tune.title,
            workDir: join(workDir, 'build'),
            altoHorn: needsAltoHorn(plan.tune as Parameters<typeof needsAltoHorn>[0]),
            log: say,
          })
        : await buildFromPdfs({
            parts: plan.parts.map((p) => ({ pdfPath: casPath(p.sha256), name: p.name, instrumentSlug: p.instrumentSlug, key: p.key })),
            songSlug,
            title: tune.title,
            tempo: tune.tempo?.bpm ?? null,
            workDir: join(workDir, 'build'),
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
    say(`Storing ${outputs.length} files`);
    const stored: LilypondOutput[] = [];
    for (const o of outputs) {
      const { sha256, size } = await storeBlob(o.path);
      stored.push({ sha256, size, name: o.name, kind: o.kind, ...(o.format ? { format: o.format } : {}), ...(o.part ? { part: o.part } : {}),
        ...(o.transposition ? { transposition: o.transposition } : {}),
      });
    }
    recordBuild(job.slug, {
      title: tune.title,
      origin: plan.kind === 'mscz' ? 'mscz' : 'omr',
      builtAt: new Date().toISOString(),
      builtBy: job.requestedBy,
      masterSha256: plan.kind === 'mscz' ? plan.masterSha : plan.sourceHash,
      outputs: stored,
      report,
    });
    job.outputs = stored.length;
    saveBuildHistory({ id: job.id, files: filesOf(stored) });
    job.passed = report.passed;
    for (const w of report.warnings) say(`Warning: ${w}`);
    const aiCost = (report as { ai?: { cost: number } }).ai?.cost;
    if (aiCost != null) say(`AI correction cost $${aiCost.toFixed(2)}.`);
    if (plan.kind === 'pdf') say('Done — draft master built from the part PDFs; see the report for what OMR fixed or missed.');
    else say(report.passed ? 'Done — every pitched part matches the MuseScore master.' : 'Done — some parts differ from the MuseScore master; see the report.');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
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
      try {
        await runJob(job);
        job.status = 'done';
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.lines.push({ t: Date.now(), msg: `Failed: ${job.error}` });
      }
      job.finishedAt = Date.now();
      saveBuildHistory(historyEntry(job));
    }
  } finally {
    working = false;
  }
}
