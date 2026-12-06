import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildProgress, fmtElapsed } from '../src/lib/build-progress.ts';

test('buildProgress follows a PDF build through parts, AI pages and engraving', () => {
  const lines = (...m) => m.map((msg) => ({ msg }));
  const start = buildProgress([], { pdf: true });
  assert.equal(start.fraction, 0);
  const p4 = buildProgress(lines('Part 1 of 9 — Flute: reading the notes from its PDF', 'Part 4 of 9 — Tenor saxophone: reading the notes from its PDF'), { pdf: true });
  assert.equal(p4.stage, 'Part 4 of 9 — Tenor saxophone · reading its notes');
  assert.deepEqual(p4.part, { index: 4, total: 9 });
  const ai = buildProgress(lines('Part 4 of 9 — Tenor saxophone: reading the notes from its PDF', 'Tenor saxophone: AI checking page 2 of 2 of its PDF'), { pdf: true });
  assert.equal(ai.stage, 'Part 4 of 9 — Tenor saxophone · AI checking page 2 of 2');
  assert.ok(ai.fraction > p4.fraction && ai.fraction < 0.85 * (4 / 9));
  const drums = buildProgress(lines('Part 8 of 9 — Drums: skipped (drum parts can\'t be read yet)'), { pdf: true });
  assert.equal(drums.stage, 'Part 8 of 9 — Drums · skipped');
  const eng = buildProgress(lines('Part 9 of 9 — Tuba: reading the notes from its PDF', 'Converting MusicXML to LilyPond', 'Engraving 37 PDFs'), { pdf: true });
  assert.equal(eng.stage, 'Engraving PDFs');
  assert.ok(eng.fraction >= 0.9 && eng.fraction < 1);
});

test('buildProgress spreads a MuseScore build over the whole bar and never goes back', () => {
  const p = buildProgress([{ msg: 'Exporting MusicXML from MuseScore' }, { msg: 'Engraving 12 PDFs' }], { pdf: false });
  assert.equal(p.fraction, 0.25);
  assert.equal(p.part, null);
  const later = buildProgress([{ msg: 'Rendering MIDI' }, { msg: 'Exporting MusicXML from MuseScore' }], { pdf: false });
  assert.equal(later.fraction, 0.85);
});

test('fmtElapsed', () => {
  assert.equal(fmtElapsed(65_000), '1:05');
  assert.equal(fmtElapsed(3_725_000), '1:02:05');
  assert.equal(fmtElapsed(-5), '0:00');
});
