import { test } from 'node:test';
import assert from 'node:assert/strict';

import { partOptionLabel, partShortLabel, audioLabel } from '../src/lib/format.js';
import { activePdf, activePdfs, activeScoreForRun } from '../src/lib/resolve.js';

function part(over) {
  return {
    sha256: 'sha',
    instrumentSlug: 'trumpet',
    instrument: 'Trumpet',
    key: 'bflat',
    partNumber: null,
    format: 'letter',
    originalName: null,
    source: null,
    ...over,
  };
}

function tune(parts) {
  return { slug: 'bella-ciao', title: 'Bella Ciao', parts, scores: [], audio: [] };
}

test('partOptionLabel leaves a uniquely-labelled part as the plain label', () => {
  const a = part({ sha256: 'a', partNumber: 1 });
  const b = part({ sha256: 'b', partNumber: 2 });
  assert.equal(partOptionLabel(a, [a, b]), 'Trumpet (B♭) 1');
  assert.equal(partOptionLabel(b, [a, b]), 'Trumpet (B♭) 2');
});

test('partOptionLabel disambiguates two same-labelled variants by filename', () => {
  // Two different Trumpet (B♭) arrangements, both with no part number — the exact
  // Bella Ciao case the dropdown could not tell apart.
  const a = part({ sha256: 'a', originalName: 'bella-ciao-for-marching-band-Trompette_en_Sib.pdf' });
  const b = part({ sha256: 'b', originalName: 'Bella Ciao v3.1 - Trumpet in Bb.pdf' });
  const la = partOptionLabel(a, [a, b]);
  const lb = partOptionLabel(b, [a, b]);
  assert.notEqual(la, lb); // distinguishable
  assert.ok(la.startsWith('Trumpet (B♭) — '));
  assert.match(la, /Trompette en Sib/);
  assert.match(lb, /v3\.1/);
});

test('partOptionLabel falls back to source when filenames are absent', () => {
  const a = part({ sha256: 'a', originalName: null, source: 'mutiny-bay-arrangements' });
  const b = part({ sha256: 'b', originalName: null, source: 'honk-all-stars' });
  assert.match(partOptionLabel(a, [a, b]), /mutiny-bay-arrangements/);
  assert.match(partOptionLabel(b, [a, b]), /honk-all-stars/);
});

test('partShortLabel drops the instrument, keeping just the part number', () => {
  const a = part({ sha256: 'a', partNumber: 1 });
  const b = part({ sha256: 'b', partNumber: 2 });
  assert.equal(partShortLabel(a, [a, b]), 'Part 1');
  assert.equal(partShortLabel(b, [a, b]), 'Part 2');
});

test('a combined chart reads "Part 1 & 2" (short) and "Trumpet (B♭) 1 & 2" (full)', () => {
  const a = part({ sha256: 'a', partNumber: 1, partNumbers: [1, 2] });
  assert.equal(partShortLabel(a, [a]), 'Part 1 & 2');
  assert.equal(partOptionLabel(a, [a]), 'Trumpet (B♭) 1 & 2');
});

test('partShortLabel disambiguates same-numbered siblings by variant tag', () => {
  // Two "Part 1" arrangements would collide, so each gets its filename tag.
  const a = part({ sha256: 'a', partNumber: 1, originalName: 'Bella Ciao - march.pdf' });
  const b = part({ sha256: 'b', partNumber: 1, originalName: 'Bella Ciao - v3.pdf' });
  const la = partShortLabel(a, [a, b]);
  const lb = partShortLabel(b, [a, b]);
  assert.notEqual(la, lb);
  assert.ok(la.startsWith('Part 1 — '));
  assert.match(lb, /v3/);
});

test('activePdf selects a specific variant by its sha (not by part number)', () => {
  const a = part({ sha256: 'aaa', originalName: 'arr-A.pdf' });
  const b = part({ sha256: 'bbb', originalName: 'arr-B.pdf' });
  const t = tune([a, b]);
  // Both have partNumber null; only a sha can address the second one.
  assert.equal(activePdf(t, 'trumpet', 'letter', 'bbb')?.sha, 'bbb');
  assert.equal(activePdf(t, 'trumpet', 'letter', 'aaa')?.sha, 'aaa');
  // Unknown/empty selection falls back to the first match.
  assert.equal(activePdf(t, 'trumpet', 'letter', null)?.sha, 'aaa');
  assert.equal(activePdf(t, 'trumpet', 'letter', 'nope')?.sha, 'aaa');
});

test('activePdf carries generated MuseScore metadata through to packet resolution', () => {
  const p = part({ sha256: 'gen', format: 'lyre', generated: true });
  const t = tune([p]);
  assert.equal(activePdf(t, 'trumpet', 'lyre', null)?.generated, true);
});

test("activePdf's label is the disambiguated variant label", () => {
  const a = part({ sha256: 'aaa', originalName: 'bella-ciao-for-marching-band-Trompette_en_Sib.pdf' });
  const b = part({ sha256: 'bbb', originalName: 'Bella Ciao v3.1 - Trumpet in Bb.pdf' });
  const t = tune([a, b]);
  assert.match(activePdf(t, 'trumpet', 'letter', 'bbb')?.label ?? '', /v3\.1/);
});

test('activeScoreForRun lets a same-number alternate win by exact sha', () => {
  const a = part({ sha256: 'default', partNumber: 2, originalName: 'Gnossienne - Trumpet 2.pdf' });
  const b = part({ sha256: 'alternate', partNumber: 2, originalName: 'Gnossienne - Trumpet 2 alt.pdf' });
  const t = tune([a, b]);

  assert.equal(activeScoreForRun(t, 'trumpet', 'letter', 'alternate', 2)?.sha, 'alternate');
});

test('activeScoreForRun carries the part-number preference when the sha is for another song', () => {
  const a = part({ sha256: 'part-1', partNumber: 1 });
  const b = part({ sha256: 'part-2', partNumber: 2 });
  const t = tune([a, b]);

  assert.equal(activeScoreForRun(t, 'trumpet', 'letter', 'previous-song-sha', 2)?.sha, 'part-2');
});

test('activePdfs keeps every part in the selected format for packets', () => {
  const letter = part({ sha256: 'letter', partNumber: 1, format: 'letter' });
  const lyre1 = part({ sha256: 'lyre-1', partNumber: 1, format: 'lyre' });
  const lyre2 = part({ sha256: 'lyre-2', partNumber: 2, format: 'lyre' });
  const t = tune([letter, lyre1, lyre2]);

  const out = activePdfs(t, 'trumpet', 'lyre');
  assert.deepEqual(
    out.map((p) => p.sha),
    ['lyre-1', 'lyre-2']
  );
  assert.deepEqual(
    out.map((p) => p.label),
    ['Trumpet (B♭) 1', 'Trumpet (B♭) 2']
  );
});

test('activePdfs falls back to all instrument parts when none match the selected format', () => {
  const letter1 = part({ sha256: 'letter-1', partNumber: 1, format: 'letter' });
  const letter2 = part({ sha256: 'letter-2', partNumber: 2, format: 'letter' });
  const t = tune([letter1, letter2]);

  assert.deepEqual(
    activePdfs(t, 'trumpet', 'lyre').map((p) => p.sha),
    ['letter-1', 'letter-2']
  );
});

test('older versions (masked original PDFs) are offered in pickers but not packets', async () => {
  const { partsForFormat, olderPartsFor, viewableDocs } = await import('../src/lib/resolve.js');
  const gen = { sha256: 'g1', instrumentSlug: 'trumpet', instrument: 'Trumpet', key: 'bflat', partNumber: 1, format: 'letter', originalName: 'song-trumpet-bflat-part1-letter.pdf', source: 'lilypond', generated: true };
  const tune = {
    slug: 's', title: 'S', status: 'Unfiled', lastModified: null,
    parts: [gen], scores: [], notes: [], audio: [], musescore: [], images: [], files: [], unreachable: [],
    masked: [
      { bucket: 'parts', sha256: 'm1', instrumentSlug: 'trumpet', instrument: 'Trumpet', key: 'bflat', partNumber: 1, format: 'letter', originalName: 'Song-Trumpet 1.pdf', source: 'scores' },
      { bucket: 'scores', sha256: 'm2', originalName: 'Song Score.pdf', source: 'scores' },
    ],
  };
  assert.deepEqual(partsForFormat(tune, 'trumpet', 'letter').map((p) => p.sha256), ['g1'], 'packets: current only');
  const picker = partsForFormat(tune, 'trumpet', 'letter', { withOlder: true });
  assert.deepEqual(picker.map((p) => p.sha256), ['g1', 'm1'], 'pickers: current first, then older');
  assert.equal(olderPartsFor(tune, 'trumpet', 'letter')[0].superseded, true);
  assert.match(partShortLabel(picker[1], picker), /original PDF$/);
  assert.doesNotMatch(partShortLabel(picker[0], picker), /original PDF|older version/);
  assert.match(partOptionLabel(picker[1], picker), /original PDF$/);
  assert.match(partOptionLabel({ ...picker[1], generated: true }, picker), /older version$/, 'a superseded app-built part');
  assert.deepEqual(activePdfs(tune, 'trumpet', 'letter').map((p) => p.sha), ['g1']);
  const docs = viewableDocs(tune, 'trumpet', 'letter');
  assert.deepEqual(docs.map((d) => d.sha), ['g1', 'm1', 'm2']);
  assert.match(docs[2].label, /^Full score — original PDF/);
});

test('audioLabel says what a recording is and where it came from', () => {
  assert.equal(audioLabel('Bad_Guy-band.mp3', false, true), 'Full band — LilyPond synth from MuseScore master');
  assert.equal(audioLabel('Bad_Guy-band.mp3', false, true, true), 'Full band — LilyPond synth from band PDFs (draft)');
  assert.equal(audioLabel('Bad_Guy-band.mp3', true), 'Full band — MuseScore synth');
  assert.equal(audioLabel('Copy of Bad_Guy_Sound_Machine-Alto_Sax.mp3'), 'Alto Sax — MP3 from Google Drive');
  assert.equal(audioLabel('Bad Guy.mp3'), 'Full band — MP3 from Google Drive');
  assert.equal(audioLabel(null), 'Full band — MP3 from Google Drive');
});
