// Admin-only LilyPond pipeline control (PLAN.md decision 9: every file
// conversion is started by an admin, enforced here on the server).
//   GET  /admin/lilypond → { jobs, builds, aiAvailable, aiSpend } — queue state, each song's
//                          last build, and AI spend totals from the build history
//   POST /admin/lilypond → { action: 'build', slugs, ai?, force?, reader? } | { action: 'build-all' } | { action: 'revert', slug }
//                          | { action: 'publish', slug, published } (a PDF draft, to players or back)
//                          | { action: 'stop', slug } (halt a queued or running build; the song keeps its last build)
// A song with a MuseScore master is converted from it; a PDF-only song gets a
// draft master read from its part PDFs by OMR (src/omr/pipeline.js).
// The hook already restricts /admin/* to admins; we re-check defensively.
import { error, json } from '@sveltejs/kit';

import { aiAvailable, allConvertibleSlugs, enqueue, getJobs, revert, stop, validTimeZone } from '$lib/server/lilypond-runner';
import { readState, setPublished } from '$lib/server/lilypond-store';
import { listBuildHistory } from '$lib/server/build-history';
import { summarizeAiSpend } from '$lib/ai-spend';

function requireAdmin(locals: App.Locals) {
  if (locals.user?.role !== 'admin') throw error(403, 'Admins only');
}

/** Per-song build summary for the Generated page (no output lists). */
function builds() {
  const out: Record<string, unknown> = {};
  for (const [slug, b] of Object.entries(readState().songs)) {
    out[slug] = {
      builtAt: b.builtAt,
      builtBy: b.builtBy,
      origin: b.origin ?? 'mscz',
      reader: b.reader ?? 'auto',
      omr: b.report.omr ?? null,
      ai: b.report.ai ?? null,
      masterSha256: b.masterSha256,
      published: b.published ?? null,
      outputs: b.outputs.length,
      parts: b.report.parts.length,
      passed: b.report.passed,
      warnings: b.report.warnings,
      checks: b.report.checks,
      derived: b.report.parts
        .filter((p) => p.derivedFrom)
        .map((p) => ({ name: p.name, derivedFrom: p.derivedFrom, moved: p.moved ?? [], outOfRange: p.outOfRange ?? 0 })),
    };
  }
  return out;
}

export function GET({ locals }) {
  requireAdmin(locals);
  return json({ jobs: getJobs(), builds: builds(), aiAvailable: aiAvailable(), aiSpend: summarizeAiSpend(listBuildHistory()) });
}

export async function POST({ locals, request }) {
  requireAdmin(locals);
  const body = await request.json().catch(() => ({}));
  // The admin's browser time zone, for the render date printed on built PDFs.
  const timeZone = validTimeZone(body.timeZone);
  const by = locals.user?.email ?? null;
  if (body.action === 'build') {
    const slugs = Array.isArray(body.slugs) ? body.slugs.map(String).filter(Boolean) : [];
    if (!slugs.length) throw error(400, 'No songs given');
    // body.ai: run the AI correction pass (PDF-only songs; spends API credit).
    // body.force: redo every step, even ones whose inputs haven't changed.
    // body.reader: 'audiveris' (override: read the PDFs with Audiveris only) or 'auto'
    // (copyist first); omitted, the song keeps its last build's choice.
    const reader = body.reader === 'audiveris' ? 'audiveris' : body.reader === 'auto' ? 'auto' : undefined;
    return json(enqueue(slugs, by, { ai: body.ai === true, force: body.force === true, timeZone, ...(reader ? { reader } : {}) }));
  }
  if (body.action === 'build-all') {
    return json(enqueue(allConvertibleSlugs(), by, { timeZone }));
  }
  if (body.action === 'stop') {
    const slug = String(body.slug || '');
    if (!slug) throw error(400, 'No song given');
    return json({ stopped: stop(slug, by) });
  }
  if (body.action === 'revert') {
    const slug = String(body.slug || '');
    if (!slug) throw error(400, 'No song given');
    return json({ reverted: revert(slug) });
  }
  if (body.action === 'publish') {
    const slug = String(body.slug || '');
    if (!slug) throw error(400, 'No song given');
    if (!setPublished(slug, body.published !== false, by)) throw error(400, 'This song has no draft build to publish');
    return json({ published: body.published !== false });
  }
  throw error(400, 'Unknown action');
}
