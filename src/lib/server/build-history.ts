// Durable history of every LilyPond build (MuseScore conversions and PDF drafts,
// with or without the AI pass), in the gitignored data/lilypond/history.json.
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

export interface BuildHistoryEntry {
  id: string;
  slug: string;
  title: string;
  kind: 'mscz' | 'pdf';
  ai: boolean;
  requestedBy: string | null;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  status: 'running' | 'done' | 'failed' | 'interrupted';
  error: string | null;
  outputs: number;
  passed: boolean | null;
  aiUsage: AiUsage | null;
  /** The server process that ran it (to spot builds a restart cut off). */
  bootId: string;
}

const MAX_ENTRIES = 1000;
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
    .map((e) => (e.status === 'running' && e.bootId !== bootId ? { ...e, status: 'interrupted' as const, error: e.error ?? 'The server restarted (a deploy) while this build ran.' } : e))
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

export function listBuildHistory(): BuildHistoryEntry[] {
  return resolveStatuses(readHistoryAt(historyPath()), BOOT_ID);
}
