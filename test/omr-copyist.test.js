import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkStructure, cleanLyrics, readWithCopyist, systemStarts, CopyistRefused } from '../src/omr/copyist.js';
import { lyricsFix } from '../src/lilypond/fixups.js';
import { buildCache } from '../src/lilypond/build-cache.js';
import { readerNote } from '../src/omr/pipeline.js';
import { renderStamp, validTimeZone } from '../src/scores/stamp.js';

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const has = (bin) => {
  try {
    execFileSync('sh', ['-c', `command -v ${bin}`]);
    return true;
  } catch {
    return false;
  }
};
const hasLilypond = has('lilypond') && has('musicxml2ly');

// A copyist-style part: 4/4, divisions 1, `<print new-system>` at each line.
const ATTR = '<attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>';
const NOTE = (s) => `<note><pitch><step>${s}</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>`;
const REST = '<note><rest/><duration>4</duration><voice>1</voice><type>whole</type></note>';
/** Bars as "C" (a note), "-" (a whole rest), "|" before a bar starting a new line. */
function part(spec, extra = '') {
  const bars = spec.split(' ');
  let n = 0;
  const ms = bars.map((b) => {
    const sys = b.startsWith('|');
    const body = b.replace('|', '');
    n += 1;
    return `<measure number="${n}">${sys ? '<print new-system="yes"/>' : ''}${n === 1 ? ATTR : ''}${body === '-' ? REST : NOTE(body)}${n === 1 ? extra : ''}</measure>`;
  });
  return `<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Voice</part-name></score-part></part-list><part id="P1">${ms.join('')}</part></score-partwise>`;
}
const bars = (xml) => [...xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)].length;

test('systemStarts lists the first bar of every line after the first', () => {
  assert.deepEqual(systemStarts(part('C D |E F |G')), [3, 5]);
});

test('checkStructure accepts bars that match the printed numbers, at any constant offset', () => {
  const xml = part('C D |E F |G A');
  const same = checkStructure(xml, [3, 5]);
  assert.equal(same.ok, true);
  // A part numbered from where it enters (its bar 1 is printed bar 12).
  const later = checkStructure(xml, [14, 16]);
  assert.equal(later.ok, true);
  assert.ok(later.notes.some((n) => /start 11 bars later/.test(n)));
  assert.equal(bars(later.xml), 6, 'nothing to expand');
  // No printed numbers: nothing to check against.
  assert.equal(checkStructure(xml, []).ok, true);
});

test('checkStructure expands a multi-bar rest copyist kept as one bar', () => {
  // Line 2 is printed as bars 3-7 (a note, then a 4-bar rest), copyist kept the rest as one bar.
  // (On line 1 the same loss is indistinguishable from a part numbered later.)
  const r = checkStructure(part('C D |E - |G'), [3, 8]);
  assert.equal(r.ok, true);
  assert.equal(bars(r.xml), 8);
  assert.deepEqual(systemStarts(r.xml), [3, 8]);
  assert.ok(r.notes.some((n) => /multi-bar rest expanded by 3/.test(n)));
});

test('checkStructure rejects a reading whose bar structure is wrong', () => {
  // A line short of bars with no rest to expand (bars were lost, not rests).
  assert.match(checkStructure(part('C D |E F |G'), [3, 8]).reason, /no rest to expand/);
  // More lines than the printed numbers show.
  assert.match(checkStructure(part('C |D |E |F'), [2, 3]).reason, /4 lines of music where the printed bar numbers show 3/);
  // A line with more bars than its printed numbers allow.
  assert.match(checkStructure(part('C D |E F G |A'), [3, 5]).reason, /more bar/);
});

/** A part from bars of `{ lyrics: string[], words?: string, rehearsal?: string }`: one quarter note per lyric. */
function texted(bars) {
  const ms = bars.map((b, i) => {
    const dir = (b.words ? `<direction><direction-type><words>${b.words}</words></direction-type></direction>` : '') +
      (b.rehearsal ? `<direction><direction-type><rehearsal>${b.rehearsal}</rehearsal></direction-type></direction>` : '');
    const notes = (b.lyrics ?? []).map((t) => `<note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><voice>1</voice><type>quarter</type><lyric number="1"><syllabic>single</syllabic><text>${t}</text></lyric></note>`);
    while (notes.length < 4) notes.push('<note><rest/><duration>1</duration><voice>1</voice><type>quarter</type></note>');
    return `<measure number="${i + 1}">${i === 0 ? ATTR : ''}${dir}${notes.join('')}</measure>`;
  });
  return `<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Voice</part-name></score-part></part-list><part id="P1">${ms.join('')}</part></score-partwise>`;
}
const lyricTexts = (xml) => [...xml.matchAll(/<lyric\b[\s\S]*?<text>([^<]*)<\/text>/g)].map((m) => m[1]);
const wordTexts = (xml) => [...xml.matchAll(/<words\b[^>]*>([^<]*)<\/words>/g)].map((m) => m[1]);

test('cleanLyrics drops an instruction copyist also read as lyrics, keeping the direction', () => {
  // "To Voice" printed between two lines: lyrics of bar 1, direction on bar 2.
  const r = cleanLyrics(texted([{ lyrics: ['To', 'Voice'] }, { words: 'To Voice' }, {}]));
  assert.deepEqual(lyricTexts(r.xml), []);
  assert.deepEqual(wordTexts(r.xml), ['To Voice']);
  assert.equal(r.dropped, 2);
});

test('cleanLyrics keeps a sung line and drops its loose copies over the next line', () => {
  const r = cleanLyrics(texted([
    { lyrics: ['In', 'the', 'af-', 'ter'] },
    { lyrics: ['life', 'You', 'could', 'be'] },
    { words: 'af- ter life' },
    { words: 'could be' },
    { words: 'tight 16th note' },
  ]));
  assert.deepEqual(lyricTexts(r.xml), ['In', 'the', 'af-', 'ter', 'life', 'You', 'could', 'be']);
  assert.deepEqual(wordTexts(r.xml), ['tight 16th note'], 'a real instruction nearby stays');
  assert.equal(r.duplicates, 2);
});

test('cleanLyrics splits off an instruction that follows a sung line at a rehearsal letter', () => {
  const r = cleanLyrics(texted([
    { lyrics: ['hell', 'to', 'pay'] },
    { lyrics: ['B', 'To', 'Trumpet'] },
    { rehearsal: 'B', words: 'To Trumpet' },
  ]));
  assert.deepEqual(lyricTexts(r.xml), ['hell', 'to', 'pay']);
});

test('checkStructure keeps sung lyrics through the bar repair', () => {
  const r = checkStructure(part('C D |E', '<lyric><text>sing</text></lyric>'), [3]);
  assert.equal(r.ok, true);
  assert.match(r.xml, /<text>sing<\/text>/);
  assert.match(r.xml, /<part-name>Voice<\/part-name>/, 'the part list survives the bar repair');
});

test('lyricsFix lines words up after grace notes and drops the verse number and stray hyphens', () => {
  const ly = 'W = \\lyricmode {\\set ignoreMelismata = ##t\\skip1 pay --\\skip1 In the af -- ter }\n\\new Lyrics \\lyricsto "v" { \\set stanza = "1." \\W }';
  const out = lyricsFix(ly);
  assert.match(out, /\\set includeGraceNotes = ##t \\set ignoreMelismata = ##t/);
  assert.doesNotMatch(out, /stanza/);
  assert.match(out, /pay\\skip1 In the af -- ter/);
});

/** A stand-in copyist CLI: copies a canned MusicXML and prints the JSON line, or refuses. */
function fakeCopyist(dir, { xml, refuse = null, questions = 0 }) {
  const src = join(dir, 'copyist-out.xml');
  writeFileSync(src, xml ?? '');
  const runs = join(dir, 'copyist-runs.log');
  const bin = join(dir, 'copyist-read');
  const ok = JSON.stringify({ ok: true, snapshot: 'test', systems: 3, bars: 5, notes: 5, questions, latent: 0, unread: 0, questionKinds: questions ? { dot: questions } : {}, questionBars: Array.from({ length: questions }, (_, i) => String(i + 2)), notices: [] });
  const body = refuse
    ? `echo '${JSON.stringify({ ok: false, why: refuse })}'\nexit 3\n`
    : `cp '${src}' "$2"\necho '${ok}'\n`;
  writeFileSync(bin, `#!/bin/sh\necho run >> '${runs}'\n${body}`, { mode: 0o755 });
  return { bin, runs: () => (existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n').length : 0) };
}

test('readWithCopyist returns the reading and its doubts, or the refusal', async () => {
  const dir = tmp('mbbb-copyist-');
  const good = fakeCopyist(dir, { xml: part('C D |E'), questions: 2 });
  const r = await readWithCopyist(join(dir, 'x.pdf'), dir, { COPYIST_BIN: good.bin });
  assert.equal(r.info.questions, 2);
  assert.deepEqual(r.info.questionBars, ['2', '3']);
  assert.equal(bars(r.xml), 3);

  const dir2 = tmp('mbbb-copyist-');
  const bad = fakeCopyist(dir2, { refuse: 'a scan' });
  await assert.rejects(readWithCopyist(join(dir2, 'x.pdf'), dir2, { COPYIST_BIN: bad.bin }), (e) => e instanceof CopyistRefused && /a scan/.test(e.message));
});

test('a draft build reads parts with copyist first and Audiveris only as the fallback', { skip: !hasLilypond && 'LilyPond not installed', timeout: 240_000 }, async () => {
  const { buildFromPdfs } = await import('../src/omr/pipeline.js');
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const dir = tmp('mbbb-copyist-build-');
  // Stand-in Audiveris (an .mxl that is plain MusicXML) and unzip, counting runs.
  writeFileSync(join(dir, 'aud.xml'), part('E F G'));
  const audRuns = join(dir, 'aud-runs.log');
  const audiveris = join(dir, 'audiveris.sh');
  writeFileSync(audiveris, `#!/bin/sh\nout="$4"\necho run >> '${audRuns}'\ncp '${join(dir, 'aud.xml')}' "$out/part.mxl"\n`, { mode: 0o755 });
  const unzip = join(dir, 'unzip.sh');
  writeFileSync(unzip, `#!/bin/sh\nif [ "$1" = "-Z1" ]; then echo score.xml; else cat "$2"; fi\n`, { mode: 0o755 });
  const audCount = () => (existsSync(audRuns) ? readFileSync(audRuns, 'utf8').trim().split('\n').length : 0);
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]).drawText('Trumpet', { x: 40, y: 700, size: 12, font: await doc.embedFont(StandardFonts.Helvetica) });
  const pdfPath = join(dir, 't.pdf');
  writeFileSync(pdfPath, await doc.save());
  const parts = [{ pdfPath, name: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat' }];
  const cache = buildCache({ indexPath: join(dir, 'cache.json'), casDir: join(dir, 'cas') });
  const build = (n, env, extra = {}) =>
    buildFromPdfs({ parts, songSlug: 's', title: 'S', tempo: 120, workDir: join(dir, `w${n}`), cache, env: { ...process.env, AUDIVERIS_BIN: audiveris, UNZIP_BIN: unzip, ...env }, ...extra });

  // copyist reads it: Audiveris never runs.
  const good = fakeCopyist(tmp('mbbb-cp-'), { xml: part('C D |E'), questions: 1 });
  const first = await build(1, { COPYIST_BIN: good.bin });
  assert.equal(good.runs(), 1);
  assert.equal(audCount(), 0);
  assert.equal(first.report.omr[0].reader, 'copyist');
  assert.equal(first.report.omr[0].flagged, 1);
  assert.ok(first.report.omr[0].notes.some((n) => /^Read by copyist .* 1 bar it was unsure of \(2\)/.test(n)));

  // Each PDF's footer names the reader its notes came from.
  const { pdfPageText } = await import('../src/omr/pdf-text.js');
  const footer = async (r, kind) => (await pdfPageText(r.outputs.find((o) => o.kind === kind && /\.pdf$/.test(o.name)).path)).flatMap((pg) => pg.items.map((t) => t.text)).join(' ').match(/from band PDFs \([^)]*\)/)?.[0];
  assert.equal(await footer(first, 'part'), 'from band PDFs (copyist)');

  // Unchanged PDF: the reading is reused, nothing runs.
  await build(2, { COPYIST_BIN: good.bin });
  assert.equal(good.runs(), 1);

  // copyist refuses: Audiveris reads it, and says why.
  const refusing = fakeCopyist(tmp('mbbb-cp-'), { refuse: 'it has no staves drawn as lines' });
  const third = await build(3, { COPYIST_BIN: refusing.bin }, { force: true });
  assert.equal(audCount(), 1);
  assert.equal(third.report.omr[0].reader, 'audiveris');
  assert.ok(third.report.omr[0].notes.some((n) => /copyist was not used because it could not read this PDF \(it has no staves/.test(n)));
  assert.equal(await footer(third, 'part'), 'from band PDFs (Audiveris)');

  // The admin override: Audiveris only, copyist never asked.
  const fourth = await build(4, { COPYIST_BIN: good.bin }, { reader: 'audiveris', force: true });
  assert.equal(good.runs(), 1);
  assert.equal(audCount(), 2);
  assert.ok(fourth.report.omr[0].notes.some((n) => /chosen for this song by an admin/.test(n)));

  // No copyist installed: every part is read with Audiveris, and the report says so.
  const fifth = await build(5, { COPYIST_BIN: join(dir, 'missing') }, { force: true });
  assert.equal(fifth.report.omr[0].reader, 'audiveris');
  assert.ok(fifth.report.warnings.some((w) => /copyist is not installed/.test(w)));
});

test('the footer names the readers a draft used, not "OMR"', () => {
  assert.equal(readerNote([{ reader: 'copyist' }, { reader: 'copyist' }], true), 'from band PDFs (copyist + AI)');
  assert.equal(readerNote([{ reader: 'audiveris' }, { reader: 'copyist' }, { skipped: 'drums', reader: 'audiveris' }], false), 'from band PDFs (copyist + Audiveris)');
  assert.equal(readerNote([{ reader: 'audiveris' }], false), 'from band PDFs (Audiveris)');
});

test('render dates print in the builder\'s time zone, not the server\'s', () => {
  const at = new Date('2026-12-06T19:05:00Z');
  assert.equal(renderStamp(at, 'America/Los_Angeles'), '2026-12-06 11:05 PST');
  assert.equal(renderStamp(at, 'America/New_York'), '2026-12-06 14:05 EST');
  assert.equal(renderStamp(new Date('2026-07-01T07:30:00Z'), 'America/Los_Angeles'), '2026-07-01 00:30 PDT');
  // No (or a bogus) zone: the band's zone, never the server's UTC.
  const prev = process.env.MBBB_TIME_ZONE;
  delete process.env.MBBB_TIME_ZONE;
  assert.equal(renderStamp(at, 'Not/AZone'), '2026-12-06 11:05 PST');
  if (prev !== undefined) process.env.MBBB_TIME_ZONE = prev;
  assert.equal(validTimeZone('Europe/London'), 'Europe/London');
  assert.equal(validTimeZone('nope'), null);
  assert.equal(validTimeZone(42), null);
});
