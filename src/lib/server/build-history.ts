// Durable history of the server's file-processing runs — every LilyPond build
// (MuseScore conversions and PDF drafts, with or without the AI pass, with the
// files each made), every Drive sync started from the web (its per-file record
// lives in data/sync-history/; this entry catches a sync a restart cut off), and
// every Recover Origins run — in the gitignored data/lilypond/history.json.
// The build queue itself is in memory (src/lib/server/lilypond-runner.ts), so a
// deploy or restart stops a running build; its entry is written when it starts
// and updated after every AI call, so an interrupted build still shows what it
// spent. An entry left "running" by an earlier server process reads back as
// "interrupted".

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { loadConfig } from '../../sync/config.js';
import type { AiUsage } from '$lib/ai-spend';
import { readState, type OmrPartReport } from './lilypond-store.js';

/** One file a build made (stored in data/cas). */
export interface HistoryFile {
  sha256: string;
  name: string;
  kind: 'score' | 'part' | 'audio' | 'source';
  format?: string;
  part?: string;
  size?: number;
  /** A "read as" transposition (alto sax for trumpet), not a part. */
  readingFor?: string;
  /** Not made again: its inputs had not changed since an earlier build. */
  reused?: boolean;
}

export interface BuildHistoryEntry {
  id: string;
  /** Song slug (builds); '' for library-wide runs. */
  slug: string;
  title: string;
  /** mscz / pdf: LilyPond builds; drive-sync: copy from Drive; origins: Recover Origins; mix: a practice mix; reading: a "read as" transposition a player asked for. */
  kind: 'mscz' | 'pdf' | 'drive-sync' | 'origins' | 'mix' | 'reading';
  ai: boolean;
  requestedBy: string | null;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  status: 'running' | 'done' | 'failed' | 'interrupted' | 'stopped';
  /** Who stopped it (status 'stopped'). */
  stoppedBy?: string | null;
  error: string | null;
  outputs: number;
  passed: boolean | null;
  aiUsage: AiUsage | null;
  /** Files a build made. */
  files?: HistoryFile[];
  /** Counts for library-wide runs (sync summary, origins result). */
  summary?: Record<string, number>;
  /** The Drive sync's record in data/sync-history/, when it finished. */
  syncHistoryId?: string | null;
  /** Synthesized from data/lilypond/state.json for a build made before this history existed. */
  fromBuildRecord?: boolean;
  /** Build steps skipped because their inputs had not changed (build cache), in words. */
  reused?: string[];
  /** An admin forced every step to run again. */
  force?: boolean;
  /** PDF builds: what OMR read and the AI changed, part by part. */
  review?: OmrPartReport[];
  /** The server process that ran it (to spot builds a restart cut off). */
  bootId: string;
}

const MAX_ENTRIES = 500;
export const BOOT_ID = randomUUID();

function historyPath(): string {
  return resolve(loadConfig().dataDir, 'lilypond', 'history.json');
}

export function readHistoryAt(path: string): BuildHistoryEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(parsed.entries) ? parsed.entries : [];
  } catch {
    return [];
  }
}

export function writeHistoryAt(path: string, entries: BuildHistoryEntry[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ entries: entries.slice(-MAX_ENTRIES) }, null, 2) + '\n', 'utf8');
  renameSync(tmp, path);
}

/** Entries newest first; a "running" entry from another process is "interrupted". */
export function resolveStatuses(entries: BuildHistoryEntry[], bootId: string): BuildHistoryEntry[] {
  return [...entries]
    .map((e) => (e.status === 'running' && e.bootId !== bootId ? { ...e, status: 'interrupted' as const, error: e.error ?? 'The server restarted (a deploy) while this ran.' } : e))
    .sort((a, b) => (b.startedAt ?? b.queuedAt) - (a.startedAt ?? a.queuedAt));
}

export function upsertAt(path: string, entry: Partial<BuildHistoryEntry> & { id: string }): void {
  const entries = readHistoryAt(path);
  const i = entries.findIndex((e) => e.id === entry.id);
  if (i >= 0) entries[i] = { ...entries[i], ...entry };
  else entries.push(entry as BuildHistoryEntry);
  writeHistoryAt(path, entries);
}

/** Record or update a build (best effort: history must never fail a build). */
export function saveBuildHistory(entry: Partial<BuildHistoryEntry> & { id: string }): void {
  try {
    upsertAt(historyPath(), { ...entry, bootId: BOOT_ID });
  } catch (err) {
    console.error('[build-history] could not save', err);
  }
}

/** Every recorded run plus builds older than the history, newest first. */
export function listBuildHistory(): BuildHistoryEntry[] {
  const entries = readHistoryAt(historyPath());
  return resolveStatuses([...entries, ...backfillFromBuilds(entries, readState().songs as Record<string, StoredBuild>)], BOOT_ID);
}

export function getHistoryEntry(id: string): BuildHistoryEntry | null {
  return listBuildHistory().find((e) => e.id === id) ?? null;
}

/**
 * A run outside the build queue (Drive sync, Recover Origins, a practice mix,
 * a "read as" transposition):
 * record its start; call the result when it ends.
 */
export function trackRun(kind: 'drive-sync' | 'origins' | 'mix' | 'reading', title: string, by: string | null, slug = '') {
  const id = randomUUID();
  const startedAt = Date.now();
  saveBuildHistory({
    id, slug, title, kind, ai: false, requestedBy: by, queuedAt: startedAt, startedAt, finishedAt: null,
    status: 'running', error: null, outputs: 0, passed: null, aiUsage: null,
  });
  return (end: { error?: string | null; summary?: Record<string, number>; syncHistoryId?: string | null; files?: HistoryFile[] }) =>
    saveBuildHistory({
      id,
      finishedAt: Date.now(),
      status: end.error ? 'failed' : 'done',
      error: end.error ?? null,
      ...(end.summary ? { summary: end.summary } : {}),
      ...(end.syncHistoryId !== undefined ? { syncHistoryId: end.syncHistoryId } : {}),
      ...(end.files ? { files: end.files, outputs: end.files.length } : {}),
    });
}

/** A minimal shape of data/lilypond/state.json's per-song builds (see lilypond-store.ts). */
interface StoredBuild {
  title: string;
  origin?: 'mscz' | 'omr';
  builtAt: string;
  builtBy: string | null;
  outputs: { sha256: string; name: string; kind: HistoryFile['kind']; format?: string; part?: string; size?: number; transposition?: { to: string } }[];
  report: { passed: boolean; ai?: AiUsage & { model?: string }; reused?: string[] };
}

export function filesOf(outputs: StoredBuild['outputs'], reusedNames: string[] = []): HistoryFile[] {
  const reused = new Set(reusedNames);
  return outputs.map((o) => ({
    sha256: o.sha256,
    name: o.name,
    kind: o.kind,
    ...(o.format ? { format: o.format } : {}),
    ...(o.part ? { part: o.part } : {}),
    ...(o.size != null ? { size: o.size } : {}),
    ...(o.transposition ? { readingFor: o.transposition.to } : {}),
    ...(reused.has(o.name) ? { reused: true } : {}),
  }));
}

/**
 * Builds recorded in state.json that the history doesn't cover (made before it
 * existed), as history entries, so every song's current build is listed.
 */
export function backfillFromBuilds(entries: BuildHistoryEntry[], songs: Record<string, StoredBuild>): BuildHistoryEntry[] {
  const out: BuildHistoryEntry[] = [];
  for (const [slug, b] of Object.entries(songs)) {
    const at = Date.parse(b.builtAt);
    if (!Number.isFinite(at)) continue;
    const covered = entries.some((e) => e.slug === slug && (e.finishedAt ?? e.startedAt ?? 0) >= at - 5 * 60 * 1000);
    if (covered) continue;
    const ai = b.report?.ai;
    out.push({
      id: `record-${slug}`,
      slug,
      title: b.title,
      kind: b.origin === 'omr' ? 'pdf' : 'mscz',
      ai: Boolean(ai),
      requestedBy: b.builtBy,
      queuedAt: at,
      startedAt: null,
      finishedAt: at,
      status: 'done',
      error: null,
      outputs: b.outputs.length,
      passed: b.report?.passed ?? null,
      aiUsage: ai ? { calls: ai.calls, inputTokens: ai.inputTokens, outputTokens: ai.outputTokens, cost: ai.cost } : null,
      files: filesOf(b.outputs),
      ...(b.report?.reused?.length ? { reused: b.report.reused } : {}),
      fromBuildRecord: true,
      bootId: '',
    });
  }
  return out;
}
