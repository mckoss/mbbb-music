import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';

import { extractPages, labelInstrument, pageKind, partSections, splitCombined } from '../src/omr/split-parts.js';
import { combinedPdfs, SCORE_ORDER } from '../src/omr/select-parts.js';

const W = 595;
const H = 842;
const page = (...items) => ({ width: W, height: H, items: items.map(([text, x, y]) => ({ text, x, y })) });

// A conductor's score, then parts — laid out as a notation program prints them:
// staff names down the score's left margin, each part's name at its top left
// (the flat printed as its own run), a running header on later pages.
const scoreFirst = page(['The Chicken Dance', 146, 75], ['Trumpet 1 in B', 44, 171], ['b', 100, 172], ['Trumpet 2 in B', 44, 210], ['Horn in F', 67, 249]);
const scoreMore = page(['Tpt.', 56, 82], ['Tpt.', 56, 118], ['Hn.', 57, 153], ['Tbn.', 54, 188]);
const head = (label) => page([label, 28, 41], ['The Chicken Dance', 147, 61], ['Polka', 62, 100]);
// A music-font glyph ("j", a flag) can sit in the margin near the top.
const more = (label) => page(['accel.', 191, 66], [label, 261, 40], ['j', 30, 70]);
const combined = [
  scoreFirst,
  scoreMore,
  head('Trumpet 1 in B'),
  more('Trumpet 1 in B'),
  head('Trumpet 2 in B'),
  more('Trumpet 2 in B'),
  head('Accordion (opt.)'),
  more('Accordion (opt.)'),
  head('Horn in E'),
];
// The flat after "Horn in E", as its own run.
combined[8].items.push({ text: 'b', x: 80, y: 42 });

test('labelInstrument reads part labels, including an E-flat horn and part numbers', () => {
  assert.deepEqual(labelInstrument('Trumpet 2 in Bb'), { slug: 'trumpet', key: 'bflat', partNumber: 2 });
  assert.equal(labelInstrument('Horn in Eb')?.slug, 'alto-horn');
  assert.equal(labelInstrument('Horn in F')?.slug, 'french-horn');
  assert.equal(labelInstrument('Accordion (opt.)'), null);
});

test('pageKind tells score pages, part openings and continuation pages apart', () => {
  assert.equal(pageKind(scoreFirst).kind, 'score');
  assert.equal(pageKind(scoreMore).kind, 'score');
  assert.deepEqual(pageKind(head('Trumpet 1 in B')), { kind: 'head', label: 'Trumpet 1 in B' });
  assert.equal(pageKind(more('Trumpet 1 in B')).kind, 'more');
  assert.deepEqual(pageKind(combined[8]), { kind: 'head', label: 'Horn in Eb' });
});

test('partSections skips the score and gives each part its pages', () => {
  const { sections, scorePages } = partSections(combined);
  assert.deepEqual(scorePages, [1, 2]);
  assert.deepEqual(
    sections.map((s) => [s.label, s.from, s.to, s.slug, s.partNumber]),
    [
      ['Trumpet 1 in B', 3, 4, 'trumpet', 1],
      ['Trumpet 2 in B', 5, 6, 'trumpet', 2],
      ['Accordion (opt.)', 7, 8, null, null],
      ['Horn in Eb', 9, 9, 'alto-horn', null],
    ],
  );
});

test('partSections leaves a single part, a score alone, or a scan unsplit', () => {
  assert.deepEqual(partSections([head('Trumpet 1 in B'), more('Trumpet 1 in B')]).sections, []);
  assert.deepEqual(partSections([scoreFirst, scoreMore]).sections, []);
  assert.deepEqual(partSections([page(), page()]).sections, []);
});

async function pdfWithPages(n) {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= n; i++) doc.addPage([100 + i, 100]); // page width tells pages apart
  return doc.save();
}

test('extractPages copies a page range, the same bytes every time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'split-'));
  const src = join(dir, 'all.pdf');
  await writeFile(src, await pdfWithPages(5));
  await extractPages(src, 2, 4, join(dir, 'a.pdf'));
  await extractPages(src, 2, 4, join(dir, 'b.pdf'));
  const a = await readFile(join(dir, 'a.pdf'));
  assert.ok(a.equals(await readFile(join(dir, 'b.pdf'))), 'deterministic output');
  const doc = await PDFDocument.load(a);
  assert.deepEqual(doc.getPages().map((p) => p.getWidth()), [102, 103, 104]);
});

test('splitCombined cuts a combined PDF into parts that replace a whole-file part PDF', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'split-'));
  const all = join(dir, 'combined.pdf');
  const scan = join(dir, 'trumpets-scan.pdf');
  const tuba = join(dir, 'tuba.pdf');
  await writeFile(all, await pdfWithPages(9));
  await writeFile(scan, await pdfWithPages(4));
  await writeFile(tuba, await pdfWithPages(1));
  const text = new Map([
    [all, combined],
    [scan, [page(), page(), page(), page()]], // a scan: no text layer
    [tuba, [head('Tuba')]],
  ]);
  const { parts, notes } = await splitCombined(
    [
      { pdfPath: scan, name: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat', partNumber: null, fileName: 'Trumpets.pdf' },
      { pdfPath: tuba, name: 'Tuba', instrumentSlug: 'tuba', key: null, partNumber: null, fileName: 'Tuba.pdf' },
    ],
    [{ pdfPath: all, name: 'the-chicken-dance.pdf' }],
    { workDir: join(dir, 'out'), order: SCORE_ORDER, readPages: async (p) => text.get(p) },
  );
  assert.deepEqual(
    parts.map((p) => [p.name, p.instrumentSlug, p.partNumber ?? null]),
    [
      ['Trumpet 1', 'trumpet', 1],
      ['Trumpet 2', 'trumpet', 2],
      ['Alto horn', 'alto-horn', null],
      ['Tuba', 'tuba', null],
    ],
  );
  assert.match(parts[0].origin, /pages 3–4 of the-chicken-dance\.pdf/);
  assert.equal((await PDFDocument.load(await readFile(parts[1].pdfPath))).getPageCount(), 2);
  assert.equal(parts[3].pdfPath, tuba, 'an unsplit part keeps its own PDF');
  assert.ok(notes.some((n) => /conductor's score .*pages 1–2/.test(n)));
  assert.ok(notes.some((n) => /Accordion/.test(n)));
  assert.ok(notes.some((n) => /Trumpets\.pdf .*combined PDF/.test(n)), 'the whole-file trumpet PDF gives way');
});

test('combinedPdfs offers the band\'s score PDFs, never the app\'s own', () => {
  const tune = {
    scores: [
      { sha256: 'band', originalName: 'the-chicken-dance.pdf', source: 'mike-koss-replica' },
      { sha256: 'draft', originalName: 'chicken-dance-score-letter.pdf', source: 'lilypond-omr' },
      { sha256: 'built', originalName: 'x-score.pdf', source: 'lilypond' },
    ],
    masked: [{ sha256: 'old', originalName: 'old-score.pdf', bucket: 'scores', source: 'mbbb-song-library' }],
  };
  assert.deepEqual(combinedPdfs(tune).map((c) => c.sha256), ['band', 'old']);
});
