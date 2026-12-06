import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { styleMarking, markingFromPages, markingFromXml, addSwing, SWING_2_1 } from '../src/omr/swing.js';
import { prepPart, mergeParts } from '../src/omr/score.js';
import { readParts, readSwing } from '../src/lilypond/musicxml.js';
import { planSong, midiLy } from '../src/lilypond/generate.js';
import { parseMidi } from '../src/lilypond/midi.js';

test('styleMarking recognises swing and straight markings, and nothing else', () => {
  for (const t of ['Swing', 'SWING', 'Med. Swing', 'Medium swing', 'Swing feel', 'Swing 8ths', 'Shuffle', 'Easy Shuffle', 'Swing!', 'Swing (♩ = 132)', 'Up-tempo swing', 'Slow swing']) {
    assert.equal(styleMarking(t), 'swing', t);
  }
  for (const t of ['Straight', 'Straight 8ths', 'Even eighths', 'No swing', 'Rock', 'Latin', 'Bossa Nova', 'Med. Straight']) {
    assert.equal(styleMarking(t), 'straight', t);
  }
  for (const t of ['Swing Low, Sweet Chariot', 'It Don\'t Mean a Thing (If It Ain\'t Got That Swing)', 'Trumpet in Bb', 'swing the door open wide and let it in', '', 'Allegro', '12']) {
    assert.equal(styleMarking(t), null, t);
  }
});

const page = (items) => ({ width: 612, height: 792, items });

test('markingFromPages reads the first marking in reading order, skipping the title', () => {
  const pages = [
    page([
      { text: 'Trumpet 1', x: 40, y: 60 },
      { text: 'Basin Street', x: 250, y: 40 },
      { text: 'Med. Swing', x: 40, y: 90 },
      { text: 'Straight', x: 300, y: 500 },
    ]),
  ];
  assert.deepEqual(markingFromPages(pages, 'Basin Street'), { style: 'swing', text: 'Med. Swing' });
  // A title word is never the marking.
  assert.equal(markingFromPages([page([{ text: 'Swing', x: 250, y: 40 }])], 'Swing'), null);
  assert.equal(markingFromPages([page([{ text: 'Allegro', x: 40, y: 90 }])], 'T'), null);
  assert.deepEqual(markingFromPages([page([]), page([{ text: 'Straight 8ths', x: 40, y: 90 }])], 'T'), { style: 'straight', text: 'Straight 8ths' });
});

test('markingFromXml reads the words OMR found', () => {
  const xml = '<measure number="1"><direction><direction-type><words>Tutti</words></direction-type></direction><direction><direction-type><words>Swing</words></direction-type></direction></measure>';
  assert.deepEqual(markingFromXml(xml, 'Song'), { style: 'swing', text: 'Swing' });
  assert.equal(markingFromXml('<words>rit.</words>', 'Song'), null);
});

const OMR = (o) => `<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>x</part-name></score-part></part-list><part id="P1">
<measure number="1"><attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>${['C', 'D', 'E', 'F', 'G', 'A', 'B', 'C'].map((s) => `<note><pitch><step>${s}</step><octave>${o}</octave></pitch><duration>1</duration><voice>1</voice><type>eighth</type></note>`).join('')}</measure>
</part></score-partwise>`;

test('addSwing gives a merged draft a silent 2:1 swing, once', () => {
  const merged = mergeParts([prepPart(OMR(5), { id: 'P1', name: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat' })], { title: 'T', tempo: 120 }).xml;
  const swung = addSwing(merged, SWING_2_1);
  assert.deepEqual(readSwing(swung), { first: 2, second: 1, unit: 8 });
  assert.doesNotMatch(swung.replace(merged, ''), /<words>/, 'nothing printed');
  assert.equal(addSwing(swung), swung);
  assert.equal(readSwing(merged), null);
});

const hasLilypond = (() => {
  try {
    execFileSync('lilypond', ['--version'], { stdio: 'ignore' });
    execFileSync('musicxml2ly', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('a draft marked Swing plays swung eighths', { skip: !hasLilypond && 'LilyPond not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-omr-swing-'));
  const merged = mergeParts(
    [prepPart(OMR(5), { id: 'P1', name: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat' }), prepPart(OMR(4), { id: 'P2', name: 'Alto Sax', instrumentSlug: 'alto-sax', key: 'eflat' })],
    { title: 'T', tempo: 120 },
  ).xml;
  const xml = addSwing(merged);
  writeFileSync(join(dir, 's.musicxml'), xml);
  execFileSync('musicxml2ly', ['--absolute', '--midi', '-o', join(dir, 'c.ly'), join(dir, 's.musicxml')], { stdio: 'ignore' });
  const src = { ...planSong(readFileSync(join(dir, 'c.ly'), 'utf8'), readParts(xml)), swing: readSwing(xml) };
  writeFileSync(join(dir, 'band.ly'), midiLy(src));
  execFileSync('lilypond', ['-o', 'band', 'band.ly'], { cwd: dir, stdio: 'ignore' });
  const tracks = parseMidi(readFileSync(join(dir, 'band.midi'))).tracks.filter((t) => t.notes.length);
  assert.equal(tracks.length, 2);
  for (const t of tracks) assert.deepEqual([...new Set(t.notes.map((n) => (n.beat % 1).toFixed(3)))].sort(), ['0.000', '0.667']);
});
