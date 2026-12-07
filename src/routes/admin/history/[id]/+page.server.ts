// One LilyPond build (or practice mix) from the Processing history, with every
// file it made or reused and the steps it skipped because nothing had changed.
import { error } from '@sveltejs/kit';

import { getHistoryEntry } from '$lib/server/build-history';
import { listUsers } from '$lib/server/users';
import { buildWhat, filesSummary } from '$lib/history-rows';
import { formatPacificDateTime } from '$lib/time';

export function load({ locals, params }) {
  if (locals.user?.role !== 'admin') throw error(403, 'Admins only');
  const e = getHistoryEntry(params.id);
  if (!e || (e.kind !== 'mscz' && e.kind !== 'pdf' && e.kind !== 'mix' && e.kind !== 'reading')) throw error(404, 'No such build');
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
      what: e.kind === 'mix' ? 'Practice mix rendered from the song’s band MIDI' : e.kind === 'reading' ? 'A part engraved for another instrument, from the song’s LilyPond build' : buildWhat(e.kind, e.ai, e.review),
      when: formatPacificDateTime(new Date(at).toISOString()),
      seconds: e.startedAt && e.finishedAt ? Math.round((e.finishedAt - e.startedAt) / 1000) : null,
      by: user?.name || e.requestedBy || 'Unknown',
      status: e.status,
      error: e.status === 'stopped' ? `Stopped by ${e.stoppedBy ? (listUsers().find((u) => u.email === e.stoppedBy)?.name || e.stoppedBy) : 'an admin'}; the song kept its previous build.` : e.error,
      ai: e.aiUsage?.calls ? e.aiUsage : null,
      summary: e.files ? filesSummary(e.files.filter((f) => !f.reused)) : `${e.outputs} files`,
      reusedFiles: (e.files ?? []).filter((f) => f.reused).length,
      reused: e.reused ?? [],
      force: Boolean(e.force),
      fromBuildRecord: Boolean(e.fromBuildRecord),
    },
    review: e.review ?? [],
    files,
  };
}
