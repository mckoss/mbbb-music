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
