import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readHistoryAt, resolveStatuses, upsertAt } from '../src/lib/server/build-history.ts';
import { addUsage, emptyUsage, fmtUsd, summarizeAiSpend } from '../src/lib/ai-spend.ts';

const entry = (over = {}) => ({
  id: 'a', slug: 'song', title: 'Song', kind: 'pdf', ai: true, requestedBy: null,
  queuedAt: 1000, startedAt: 1000, finishedAt: null, status: 'running', error: null,
  outputs: 0, passed: null, aiUsage: emptyUsage(), bootId: 'boot-1', ...over,
});

test('build history records a build and merges updates (live AI spend)', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'mbbb-bh-')), 'lilypond', 'history.json');
  upsertAt(path, entry());
  upsertAt(path, { id: 'a', aiUsage: addUsage(emptyUsage(), { calls: 1, cost: 0.12 }) });
  upsertAt(path, { id: 'a', status: 'done', finishedAt: 5000, outputs: 40 });
  const [e] = readHistoryAt(path);
  assert.equal(e.status, 'done');
  assert.equal(e.outputs, 40);
  assert.equal(e.aiUsage.calls, 1);
  assert.equal(readHistoryAt(join(tmpdir(), 'no-such-dir-mbbb', 'h.json')).length, 0);
});

test('a build left running by an earlier server reads as interrupted, newest first', () => {
  const list = resolveStatuses(
    [entry({ id: 'old', startedAt: 1000, bootId: 'boot-0' }), entry({ id: 'now', startedAt: 2000, bootId: 'boot-1' })],
    'boot-1',
  );
  assert.deepEqual(list.map((e) => [e.id, e.status]), [['now', 'running'], ['old', 'interrupted']]);
  assert.match(list[1].error, /restarted/);
});

test('summarizeAiSpend totals this month, last 30 days and all time', () => {
  const now = Date.UTC(2026, 11, 6, 15);
  const day = 24 * 3600 * 1000;
  const u = (cost, calls = 3) => ({ ...emptyUsage(), cost, calls });
  const s = summarizeAiSpend(
    [
      { queuedAt: now - day, startedAt: now - day, aiUsage: u(0.74) },
      { queuedAt: now - 10 * day, startedAt: now - 10 * day, aiUsage: u(0.5) }, // November, within 30 days
      { queuedAt: now - 60 * day, startedAt: now - 60 * day, aiUsage: u(2) },
      { queuedAt: now, startedAt: now, aiUsage: null }, // no AI
      { queuedAt: now, startedAt: now, aiUsage: u(0, 0) }, // AI build that made no calls
    ],
    now,
  );
  assert.ok(Math.abs(s.thisMonth - 0.74) < 1e-9);
  assert.ok(Math.abs(s.last30Days - 1.24) < 1e-9);
  assert.ok(Math.abs(s.allTime - 3.24) < 1e-9);
  assert.equal(s.aiBuilds, 3);
  assert.equal(s.calls, 9);
  assert.equal(fmtUsd(0.738), '$0.74');
  assert.equal(fmtUsd(-0.001), '$0.00');
});

test('builds older than the history are listed from their build record, once', async () => {
  const { backfillFromBuilds, filesOf } = await import('../src/lib/server/build-history.ts');
  const songs = {
    tracksuit: {
      title: 'Tracksuit', origin: 'omr', builtAt: '2026-12-06T14:00:00Z', builtBy: 'a@x',
      outputs: [
        { sha256: 's1', name: 'tracksuit-score-letter.pdf', kind: 'score', format: 'letter', part: 'Full score' },
        { sha256: 's2', name: 'tracksuit-alto-sax-part1-for-trumpet-bflat-lyre.pdf', kind: 'part', format: 'lyre', part: 'Alto Sax 1', transposition: { to: 'trumpet' } },
      ],
      report: { passed: false, ai: { model: 'm', calls: 9, inputTokens: 1, outputTokens: 2, cost: 0.74 } },
    },
    covered: { title: 'Covered', builtAt: '2026-12-06T15:00:00Z', builtBy: null, outputs: [], report: { passed: true } },
  };
  const at = Date.parse('2026-12-06T15:00:30Z');
  const list = backfillFromBuilds([entry({ id: 'x', slug: 'covered', finishedAt: at, status: 'done' })], songs);
  assert.deepEqual(list.map((e) => e.slug), ['tracksuit']);
  const [t] = list;
  assert.equal(t.kind, 'pdf');
  assert.equal(t.fromBuildRecord, true);
  assert.equal(t.aiUsage.cost, 0.74);
  assert.equal(t.files[1].readingFor, 'trumpet');
  assert.deepEqual(filesOf([{ sha256: 'a', name: 'x.mp3', kind: 'audio' }]), [{ sha256: 'a', name: 'x.mp3', kind: 'audio' }]);
});

test('history rows describe each kind of run in words', async () => {
  const { filesSummary, buildWhat, syncChanges } = await import('../src/lib/history-rows.ts');
  assert.equal(filesSummary([{ kind: 'part', name: 'a.pdf' }, { kind: 'part', name: 'b.pdf' }, { kind: 'audio', name: 'c.mp3' }, { kind: 'source', name: 'd.ly' }]), '2 PDFs · 1 MP3 · 1 other file');
  assert.equal(filesSummary([]), 'no files');
  assert.match(buildWhat('mscz', false), /from the MuseScore master/);
  assert.match(buildWhat('pdf', true, [{ reader: 'copyist' }, { reader: 'copyist' }]), /\(copyist \+ AI\)$/);
  assert.match(buildWhat('pdf', false, [{ reader: 'copyist' }, { reader: 'audiveris' }, { skipped: 'x' }]), /\(copyist \+ Audiveris\)$/);
  // Builds made before copyist read every part with Audiveris.
  assert.match(buildWhat('pdf', true, [{}]), /\(Audiveris \+ AI\)$/);
  assert.equal(syncChanges({ added: 3, updated: 2, removed: 1 }), '3 new, 2 updated, 1 removed');
  assert.equal(syncChanges({}), 'no changes');
});
