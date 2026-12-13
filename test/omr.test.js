import { test } from 'node:test';
import assert from 'node:assert/strict';

import { systemStartNumbers, repairMeasures, transposeFor, prepPart, mergeParts, findTempo, lastBarLength, tempoFromWords } from '../src/omr/score.js';
import { selectPdfParts } from '../src/omr/select-parts.js';

// Synthetic OMR output: 4/4, divisions 1. System 1 = bars 1-2 where bar 2 is a
// multi-bar rest OMR read as one bar (the PDF says system 2 starts at bar 5);
// system 2 = an empty measure and a note.
const note = (step) => `<note><pitch><step>${step}</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note>`;
const OMR = `<score-partwise><part-list><score-part id="P1"><part-name>Voice</part-name></score-part></part-list>
<part id="P1">
<measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>${note('C')}</measure>
<measure number="2"><attributes><measure-style><multiple-rest>1</multiple-rest></measure-style></attributes><note print-object="no"><rest measure="yes"/><duration>4</duration></note></measure>
<measure number="3"><print new-system="yes"/></measure>
<measure number="4">${note('E')}</measure>
</part></score-partwise>`;

const measuresOf = (xml) => [...xml.matchAll(/<measure\b[\s\S]*?<\/measure>/g)].map((m) => m[0]);

test('systemStartNumbers reads left-margin numbers, ignoring page numbers', () => {
  const pages = [
    { width: 600, height: 800, items: [{ text: '5', x: 40, y: 300 }, { text: '9', x: 40, y: 400 }, { text: '3', x: 300, y: 350 }] },
    { width: 600, height: 800, items: [{ text: '2', x: 40, y: 30 }, { text: '14', x: 41, y: 100 }] },
  ];
  assert.deepEqual(systemStartNumbers(pages), [5, 9, 14]);
});

test('systemStartNumbers ignores time-signature digits printed in a text font', () => {
  // A part's first line: the bar number sits at the left edge, the 4/4 further in.
  const pages = [
    { width: 595, height: 842, items: [{ text: '1', x: 28, y: 102 }, { text: '4', x: 57, y: 118 }, { text: '4', x: 57, y: 127 }, { text: '5', x: 28, y: 177 }, { text: '11', x: 28, y: 252 }] },
  ];
  assert.deepEqual(systemStartNumbers(pages), [5, 11]);
});

test('repairMeasures expands a misread multi-bar rest and fills empty bars', () => {
  const { xml, notes } = repairMeasures(OMR, [5]);
  const ms = measuresOf(xml);
  assert.equal(ms.length, 6, 'system 1 grows from 2 to 4 bars');
  assert.match(ms[1], /<multiple-rest>3<\/multiple-rest>/);
  assert.match(ms[2], /<rest measure="yes"\/><duration>4<\/duration>/);
  assert.match(ms[4], /<rest measure="yes"\/><duration>4<\/duration>/, 'the empty bar got a full rest');
  assert.deepEqual(ms.map((m) => m.match(/number="(\d+)"/)[1]), ['1', '2', '3', '4', '5', '6']);
  assert.ok(notes.some((n) => /expanded by 2/.test(n)));
  assert.ok(notes.some((n) => /empty/.test(n)));
});

test('repairMeasures reports lines OMR missed or overfilled', () => {
  assert.ok(repairMeasures(OMR, [5, 9]).notes.some((n) => /missed 1 line at the end \(from bar 9\)/.test(n)));
  assert.ok(repairMeasures(OMR, [2]).notes.some((n) => /1 extra bar/.test(n)));
  assert.ok(repairMeasures(OMR, []).notes.some((n) => /No printed measure numbers/.test(n)));
});

test('repairMeasures replaces the spacer of a bar read as empty, so it stays one bar long', () => {
  // copyist writes a multi-bar rest whose count it missed as a lone <forward>.
  const xml = OMR.replace('<measure number="3"><print new-system="yes"/></measure>', '<measure number="3"><print new-system="yes"/><forward><duration>4</duration><voice>1</voice></forward></measure>');
  const { xml: out, notes } = repairMeasures(xml, [5]);
  const ms = measuresOf(out);
  assert.doesNotMatch(ms[4], /<forward>/);
  assert.match(ms[4], /<rest measure="yes"\/><duration>4<\/duration>/);
  assert.ok(!notes.some((n) => /more than one bar/.test(n)));
});

test('repairMeasures flags a bar holding more than a bar of time', () => {
  const xml = OMR.replace('<measure number="4">', '<measure number="4"><forward><duration>4</duration><voice>1</voice></forward>');
  assert.ok(repairMeasures(xml, [5]).notes.some((n) => /Measure 6 holds more than one bar of time/.test(n)));
});

test('transposeFor knows the band instruments', () => {
  assert.deepEqual(transposeFor('trumpet', 'bflat', 'G'), { diatonic: -1, chromatic: -2 });
  assert.deepEqual(transposeFor('alto-sax', 'eflat', 'G'), { diatonic: -5, chromatic: -9 });
  assert.deepEqual(transposeFor('tenor-sax', 'bflat', 'G'), { diatonic: -8, chromatic: -14 });
  assert.equal(transposeFor('trombone', 'bflat', 'F'), null, 'bass-clef trombone is concert');
  assert.deepEqual(transposeFor('trombone', 'bflat', 'G'), { diatonic: -8, chromatic: -14 }, 'treble-clef trombone is in B♭');
  assert.equal(transposeFor('flute', null, 'G'), null);
  assert.equal(transposeFor('trumpet', 'c', 'G'), null, 'a C trumpet part is concert');
});

test('prepPart names the part, adds transposition and a MIDI sound', () => {
  const p = prepPart(OMR, { id: 'P3', name: 'Trumpet 1', instrumentSlug: 'trumpet', key: 'bflat' });
  assert.match(p.scorePart, /<score-part id="P3"><part-name>Trumpet 1<\/part-name>/);
  assert.match(p.scorePart, /<midi-program>57<\/midi-program>/);
  assert.match(p.measures[0], /<transpose><diatonic>-1<\/diatonic><chromatic>-2<\/chromatic><\/transpose><\/attributes>/);
});

test('tempoFromWords turns the words "= 180" into a metronome mark, once', () => {
  const words = (w) => `<direction placement="above"><direction-type><words font-style="italic">${w}</words></direction-type><voice>1</voice></direction>`;
  const bar = (w) => `<measure number="1"><attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>${words('Polka')}${words(w)}<note><pitch><step>C</step><octave>5</octave></pitch><duration>8</duration></note></measure>`;
  const a = { measures: [bar('= 180')] };
  const b = { measures: [bar('q = 180')] };
  assert.equal(tempoFromWords([a, b]), true);
  assert.match(a.measures[0], /<metronome><beat-unit>quarter<\/beat-unit><per-minute>180<\/per-minute><\/metronome>/);
  assert.match(a.measures[0], /<sound tempo="180"\/>/);
  assert.match(a.measures[0], /Polka/);
  assert.doesNotMatch(b.measures[0], /= 180|metronome/);
  assert.match(b.measures[0], /Polka/);
  // Compound time: a dotted quarter beat.
  const c = { measures: [bar('= 120').replace('<beats>4</beats><beat-type>4</beat-type>', '<beats>6</beats><beat-type>8</beat-type>')] };
  assert.equal(tempoFromWords([c]), true);
  assert.match(c.measures[0], /<beat-unit>quarter<\/beat-unit><beat-unit-dot\/><per-minute>120<\/per-minute>.*<sound tempo="180"\/>/);
  // Ordinary words, or a real metronome mark already there, are left alone.
  const d = { measures: [bar('Swing')] };
  assert.equal(tempoFromWords([d]), false);
  assert.match(d.measures[0], /Swing/);
});

test('mergeParts pads short parts and sets a tempo when none was read', () => {
  const a = prepPart(OMR, { id: 'P1', name: 'Alto', instrumentSlug: 'alto-sax', key: 'eflat' });
  const b = prepPart(repairMeasures(OMR, [5]).xml, { id: 'P2', name: 'Trombone', instrumentSlug: 'trombone' });
  const { xml, notes } = mergeParts([a, b], { title: 'Synthetic & Song', tempo: 96 });
  assert.match(xml, /<work-title>Synthetic &amp; Song<\/work-title>/);
  assert.equal((xml.match(/<score-part /g) ?? []).length, 2);
  const parts = [...xml.matchAll(/<part id="(P\d)">([\s\S]*?)<\/part>/g)];
  assert.deepEqual(parts.map((p) => measuresOf(p[2]).length), [6, 6]);
  assert.ok(notes.some((n) => /^Alto: 2 bars shorter/.test(n)));
  assert.equal(findTempo(measuresOf(parts[0][2])), 96);
});

test('padding bars are whole-bar rests as long as the part\'s own bar', () => {
  const bar = (n, extra = '') => `<measure number="${n}">${extra}<note><pitch><step>C</step><octave>5</octave></pitch><duration>36</duration><voice>1</voice><type>half</type><dot/></note></measure>`;
  const short = { id: 'P1', name: 'Short', scorePart: '<score-part id="P1"><part-name>Short</part-name></score-part>', measures: [bar(1, '<attributes><divisions>12</divisions><time><beats>3</beats><beat-type>4</beat-type></time></attributes>')] };
  const long = { ...short, id: 'P2', name: 'Long', measures: [bar(1), bar(2), bar(3)] };
  assert.equal(lastBarLength(short.measures), 36);
  const { xml } = mergeParts([short, long], { title: 'T' });
  const p1 = xml.match(/<part id="P1">([\s\S]*?)<\/part>/)[1];
  assert.equal((p1.match(/<rest measure="yes"\/><duration>36<\/duration>/g) ?? []).length, 2);
});

test('selectPdfParts picks one Letter PDF per part, in score order', () => {
  const tune = {
    parts: [
      { sha256: 't1l', instrumentSlug: 'trumpet', partNumber: 1, format: 'lyre', key: 'bflat' },
      { sha256: 't1L', instrumentSlug: 'trumpet', partNumber: 1, format: 'letter', key: 'bflat' },
      { sha256: 'tb', instrumentSlug: 'trombone', partNumber: null, format: 'letter' },
      { sha256: 'fl', instrumentSlug: 'flute', partNumber: null, format: 'letter' },
      { sha256: 'shared', instrumentSlug: 'trumpet', shared: true, format: 'letter' },
      { sha256: 'gen', instrumentSlug: 'tuba', generated: true, format: 'letter' },
    ],
  };
  const picked = selectPdfParts(tune);
  assert.deepEqual(picked.map((p) => p.sha256), ['fl', 't1L', 'tb']);
  assert.match(picked[1].name, /Trumpet.* 1$/);
  assert.equal(picked[1].key, 'bflat');
});

test('selectPdfParts reads the band PDFs a published draft masks, not its own output', () => {
  const tune = {
    parts: [{ sha256: 'gen', instrumentSlug: 'trumpet', partNumber: 1, format: 'letter', generated: true }],
    masked: [
      { bucket: 'parts', sha256: 'band', instrumentSlug: 'trumpet', partNumber: 1, format: 'letter' },
      { bucket: 'scores', sha256: 'score', format: 'letter' },
    ],
  };
  assert.deepEqual(selectPdfParts(tune).map((p) => p.sha256), ['band']);
});

test('prepPart drops OMR lyrics (misread text on an instrument part)', () => {
  const xml = '<part id="P1"><measure number="1"><note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><type>whole</type><lyric number="1"><syllabic>single</syllabic><text>rit.</text></lyric></note></measure></part>';
  const p = prepPart(xml, { id: 'P1', name: 'Flute', instrumentSlug: 'flute' });
  assert.doesNotMatch(p.measures.join(''), /<lyric/);
  assert.match(p.measures.join(''), /<step>C<\/step>/);
});
