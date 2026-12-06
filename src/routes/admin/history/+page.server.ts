// Admin-only Processing history: every LilyPond build (MuseScore conversions
// and PDF drafts, with their AI spend) and every Drive sync, newest first, with
// AI spend totals. Builds come from data/lilypond/history.json
// (src/lib/server/build-history.ts), syncs from data/sync-history/.
import { error } from '@sveltejs/kit';

import { loadConfig } from '../../../sync/config.js';
import { historyDirFor, listSyncRuns } from '../../../sync/history.js';
import { listUsers } from '$lib/server/users';
import { listBuildHistory } from '$lib/server/build-history';
import { summarizeAiSpend } from '$lib/ai-spend';
import { formatPacificDateTime } from '$lib/time';

export async function load({ locals }) {
  if (locals.user?.role !== 'admin') throw error(403, 'Admins only');
  const names = new Map(listUsers().map((u) => [u.email, u.name || u.email]));
  const who = (email: string | null | undefined) => (email ? (names.get(email) ?? email) : 'Unknown');
  const builds = listBuildHistory();
  const rows = [
    ...builds.map((b) => {
      const at = b.startedAt ?? b.queuedAt;
      return {
        type: 'build' as const,
        id: b.id,
        at,
        when: formatPacificDateTime(new Date(at).toISOString()),
        seconds: b.finishedAt && b.startedAt ? Math.round((b.finishedAt - b.startedAt) / 1000) : null,
        by: who(b.requestedBy),
        slug: b.slug,
        title: b.title,
        what: b.kind === 'mscz' ? 'LilyPond from MuseScore master' : b.ai ? 'Draft from PDFs, with AI' : 'Draft from PDFs',
        status: b.status,
        error: b.error,
        outputs: b.outputs,
        aiUsage: b.aiUsage,
      };
    }),
    ...(await listSyncRuns(historyDirFor(loadConfig().dataDir))).map((r) => {
      const at = Date.parse(r.startedAt);
      const counts = (r.changeCounts ?? {}) as Record<string, number>;
      return {
        type: 'sync' as const,
        id: r.id as string,
        at,
        when: formatPacificDateTime(r.startedAt),
        seconds: Math.max(0, Math.round((Date.parse(r.finishedAt) - at) / 1000)),
        by: r.trigger?.by ? who(r.trigger.by) : r.trigger?.via === 'cli' ? 'Command line' : 'Unknown',
        ok: Boolean(r.ok),
        error: (r.error as string | null) ?? null,
        changed: Object.values(counts).reduce((n, c) => n + (c ?? 0), 0),
        seen: (r.summary?.seen as number | undefined) ?? null,
      };
    }),
  ].sort((a, b) => b.at - a.at);
  return { rows, aiSpend: summarizeAiSpend(builds) };
}
