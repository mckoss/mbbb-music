// Admin-only Processing history: every file-processing run, newest first —
// copies from Google Drive (data/sync-history/, plus syncs a restart cut off),
// LilyPond builds with the files each made and their AI spend, and Recover
// Origins runs (data/lilypond/history.json, src/lib/server/build-history.ts).
import { error } from '@sveltejs/kit';

import { loadConfig } from '../../../sync/config.js';
import { historyDirFor, listSyncRuns } from '../../../sync/history.js';
import { listUsers } from '$lib/server/users';
import { listBuildHistory } from '$lib/server/build-history';
import { summarizeAiSpend } from '$lib/ai-spend';
import { buildWhat, filesSummary, syncChanges } from '$lib/history-rows';
import { formatPacificDateTime } from '$lib/time';

export interface HistoryRow {
  key: string;
  category: 'drive' | 'lilypond' | 'origins' | 'mix' | 'reading';
  at: number;
  when: string;
  seconds: number | null;
  by: string;
  title: string;
  what: string;
  detail: string;
  status: 'running' | 'done' | 'failed' | 'interrupted' | 'stopped';
  error: string | null;
  href: string | null;
  ai: { cost: number; calls: number; inputTokens: number; outputTokens: number } | null;
  note: string | null;
  /** Build steps skipped because their inputs had not changed. */
  reused: string[];
}

/** "Made 3 PDFs · 1 MP3; reused 21 unchanged files" for a build's files. */
function madeDetail(files: { kind: string; name: string; reused?: boolean }[] | undefined, outputs: number): string {
  if (!files) return `Made ${outputs} files`;
  const made = files.filter((f) => !f.reused);
  const reused = files.length - made.length;
  const madeText = made.length ? `Made ${filesSummary(made)}` : 'Made nothing new';
  return reused ? `${madeText}; reused ${reused} unchanged file${reused === 1 ? '' : 's'}` : madeText;
}

export async function load({ locals }) {
  if (locals.user?.role !== 'admin') throw error(403, 'Admins only');
  const names = new Map(listUsers().map((u) => [u.email, u.name || u.email]));
  const who = (email: string | null | undefined) => (email ? (names.get(email) ?? email) : 'Unknown');
  const when = (ms: number) => formatPacificDateTime(new Date(ms).toISOString());
  const secs = (a: number | null, b: number | null) => (a != null && b != null ? Math.max(0, Math.round((b - a) / 1000)) : null);

  const entries = listBuildHistory();
  const rows: HistoryRow[] = [];
  for (const e of entries) {
    const at = e.startedAt ?? e.queuedAt;
    if (e.kind === 'mscz' || e.kind === 'pdf') {
      rows.push({
        key: `b-${e.id}`,
        category: 'lilypond',
        at,
        when: when(at),
        seconds: secs(e.startedAt, e.finishedAt),
        by: who(e.requestedBy),
        title: e.title,
        what: buildWhat(e.kind, e.ai, e.review),
        detail: e.status === 'done' ? madeDetail(e.files, e.outputs) : '',
        status: e.status,
        error: e.status === 'stopped' ? `Stopped by ${who(e.stoppedBy ?? null)}; the song kept its previous build.` : e.status === 'done' ? null : e.error,
        href: `/admin/history/${encodeURIComponent(e.id)}`,
        ai: e.aiUsage?.calls ? e.aiUsage : null,
        note: e.fromBuildRecord
          ? 'From the song’s build record (made before this history began).'
          : e.force
            ? 'Full rebuild: every step ran again.'
            : null,
        reused: e.reused ?? [],
      });
    } else if (e.kind === 'mix') {
      rows.push({
        key: `m-${e.id}`,
        category: 'mix',
        at,
        when: when(at),
        seconds: secs(e.startedAt, e.finishedAt),
        by: who(e.requestedBy),
        title: e.title,
        what: 'Rendered a practice mix from the song’s band MIDI (made once, then kept)',
        detail: '',
        status: e.status,
        error: e.error,
        href: e.status === 'done' ? `/admin/history/${encodeURIComponent(e.id)}` : null,
        ai: null,
        note: null,
        reused: [],
      });
    } else if (e.kind === 'reading') {
      rows.push({
        key: `r-${e.id}`,
        category: 'reading',
        at,
        when: when(at),
        seconds: secs(e.startedAt, e.finishedAt),
        by: who(e.requestedBy),
        title: e.title,
        what: 'Engraved a part for another instrument from the song’s LilyPond build (a player asked; made once, then kept)',
        detail: '',
        status: e.status,
        error: e.error,
        href: e.status === 'done' ? `/admin/history/${encodeURIComponent(e.id)}` : null,
        ai: null,
        note: null,
        reused: [],
      });
    } else if (e.kind === 'origins') {
      const s = e.summary ?? {};
      rows.push({
        key: `o-${e.id}`,
        category: 'origins',
        at,
        when: when(at),
        seconds: secs(e.startedAt, e.finishedAt),
        by: who(e.requestedBy),
        title: 'Recover file origins',
        what: 'Recorded where each stored file came from',
        detail: e.summary ? `${s.written ?? 0} written, ${s.skipped ?? 0} already recorded · ${s.blobs ?? 0} files checked` : '',
        status: e.status,
        error: e.error,
        href: null,
        ai: null,
        note: null,
        reused: [],
      });
    } else if (e.kind === 'drive-sync' && !e.syncHistoryId) {
      // A finished sync is listed from its own record below; this is one that
      // failed before writing it, or that a restart cut off.
      rows.push({
        key: `d-${e.id}`,
        category: 'drive',
        at,
        when: when(at),
        seconds: secs(e.startedAt, e.finishedAt),
        by: who(e.requestedBy),
        title: 'Copy from Google Drive',
        what: 'Copied new and changed files from the band’s Drive folders',
        detail: '',
        status: e.status,
        error: e.error,
        href: null,
        ai: null,
        note: null,
        reused: [],
      });
    }
  }
  for (const r of await listSyncRuns(historyDirFor(loadConfig().dataDir))) {
    const at = Date.parse(r.startedAt);
    const seen = r.summary?.seen as number | undefined;
    const failed = (r.failed?.length as number | undefined) ?? 0;
    rows.push({
      key: `s-${r.id}`,
      category: 'drive',
      at,
      when: when(at),
      seconds: secs(at, Date.parse(r.finishedAt)),
      by: r.trigger?.by ? who(r.trigger.by) : r.trigger?.via === 'cli' ? 'Command line' : 'Unknown',
      title: 'Copy from Google Drive',
      what: 'Copied new and changed files from the band’s Drive folders',
      detail: `${syncChanges((r.changeCounts ?? {}) as Record<string, number>)}${seen != null ? ` · ${seen.toLocaleString()} files checked` : ''}${failed ? ` · ${failed} download${failed === 1 ? '' : 's'} failed` : ''}`,
      status: r.ok ? 'done' : 'failed',
      error: (r.error as string | null) ?? null,
      href: `/admin/sync-history/${r.id}`,
      ai: null,
      note: null,
      reused: [],
    });
  }
  rows.sort((a, b) => b.at - a.at);
  return { rows, aiSpend: summarizeAiSpend(entries) };
}
