// One LilyPond build from the Processing history, with every file it made.
import { error } from '@sveltejs/kit';

import { getHistoryEntry } from '$lib/server/build-history';
import { listUsers } from '$lib/server/users';
import { buildWhat, filesSummary } from '$lib/history-rows';
import { formatPacificDateTime } from '$lib/time';

export function load({ locals, params }) {
  if (locals.user?.role !== 'admin') throw error(403, 'Admins only');
  const e = getHistoryEntry(params.id);
  if (!e || (e.kind !== 'mscz' && e.kind !== 'pdf')) throw error(404, 'No such build');
  const user = e.requestedBy ? listUsers().find((u) => u.email === e.requestedBy) : null;
  const at = e.startedAt ?? e.queuedAt;
  const files = [...(e.files ?? [])].sort(
    (a, b) => (a.part ?? '').localeCompare(b.part ?? '') || (a.format ?? '').localeCompare(b.format ?? '') || a.name.localeCompare(b.name),
  );
  return {
    entry: {
      id: e.id,
      slug: e.slug,
      title: e.title,
      what: buildWhat(e.kind, e.ai),
      when: formatPacificDateTime(new Date(at).toISOString()),
      seconds: e.startedAt && e.finishedAt ? Math.round((e.finishedAt - e.startedAt) / 1000) : null,
      by: user?.name || e.requestedBy || 'Unknown',
      status: e.status,
      error: e.error,
      ai: e.aiUsage?.calls ? e.aiUsage : null,
      summary: e.files ? filesSummary(e.files) : `${e.outputs} files`,
      fromBuildRecord: Boolean(e.fromBuildRecord),
    },
    files,
  };
}
