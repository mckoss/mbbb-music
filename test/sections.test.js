import test from 'node:test';
import assert from 'node:assert/strict';
import { songSections, markSections, sectionDefs } from '../src/lilypond/sections.js';
import { splitPianoStaves } from '../src/lilypond/fixups.js';
import { extraStaffName, partSlug, NOT_IN_BAND } from '../src/lilypond/generate.js';
import { readParts } from '../src/lilypond/musicxml.js';
import { detectInstrument, detectPartNumbers } from '../src/sync/instruments.js';

const note = (dur, extra = '') => `<note><pitch><step>C</step><octave>4</octave></pitch><duration>${dur}</duration><voice>1</voice>${extra}</note>`;
const bar = (n, body, attrs = '') => `<measure number="${n}"${attrs}>${body}</measure>`;
const final = '<barline location="right"><bar-style>light-heavy</bar-style></barline>';
const time = (b, t) => `<attributes><divisions>1</divisions><time><beats>${b}</beats><beat-type>${t}</beat-type></time></attributes>`;
const words = (t) => `<direction><direction-type><words font-size="16">${t}</words></direction-type></direction>`;

// Two songs: 4/4 (2 bars), then 3/4 with a one-beat pickup and bar numbers from 1 again.
const twoSongs = `<score-partwise><part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part></part-list><part id="P1">${[
  bar(1, time(4, 4) + words('First Song') + note(4)),
  bar(2, note(4) + final),
  bar(0, time(3, 4) + words('Second &amp; Last') + note(1), ' implicit="yes"'),
  bar(1, note(3)),
  bar(2, note(3) + final),
].join('')}</part></score-partwise>`;

test('songSections finds each song, its title and pickup, and renumbers the bars', () => {
  const r = songSections(twoSongs);
  assert.deepEqual(r.sections, [
    { measure: 1, title: 'First Song', partial: null },
    { measure: 3, title: 'Second & Last', partial: '1*1/4' },
  ]);
  assert.deepEqual(r.short, [{ measure: 3, pad: [1, 2] }]);
  assert.deepEqual(r.bars, [[1, 1], [1, 1], [3, 4], [3, 4], [3, 4]]);
  assert.deepEqual([...r.xml.matchAll(/<measure number="(\d+)"/g)].map((m) => m[1]), ['1', '2', '3', '4', '5']);
  assert.doesNotMatch(r.xml, /implicit/);
});

test('songSections leaves a one-song score alone', () => {
  const one = twoSongs.replace(final, '');
  const r = songSections(one);
  assert.equal(r.xml, one);
  assert.deepEqual(r.sections, []);
});

const converted = `PartPOneVoiceOne = {
    \\clef "treble" \\time 4/4 c'1 | % 2
    c'1 \\bar "|."
    | % 3
    \\time 3/4 c'4 s2 | % 4
    c'2. | % 5
    c'2. \\bar "|."
    }

PartPOneVoiceTwo = {
    s1*2 s2. s2. | % 5
    e'2. \\bar "|."
    }

\\score { << \\new Staff << \\context Voice = "a" { \\voiceOne \\PartPOneVoiceOne } \\context Voice = "b" { \\voiceTwo \\PartPOneVoiceTwo } >> >> }
`;

test('markSections titles each song and trims the pickup bar\'s padding', () => {
  const r = songSections(twoSongs);
  const out = markSections(converted, r.sections, r.short, r.bars);
  assert.match(out, /PartPOneVoiceOne = \{ \\mbbbSongFirst "First Song"/);
  assert.match(out, /\| % 3\n\s+\\mbbbSong "Second & Last" \\partial 1\*1\/4\n\s+\\time 3\/4 c'4\s+% 4/);
  // The silent second voice: the padding comes off the skip that covers bar 3, and no title.
  assert.match(out, /PartPOneVoiceTwo = \{\n\s+s1\*2 s1\*1\/4 s2\. \| % 5/);
  assert.doesNotMatch(out.match(/PartPOneVoiceTwo = [\s\S]*?\n {4}\}/)[0], /mbbbSong "/);
});

test('markSections does nothing for a single song', () => {
  assert.equal(markSections(converted, [], []), converted);
});

test('sectionDefs: a new line on Letter, a new page on a Lyre card, nothing in the MIDI', () => {
  assert.match(sectionDefs('letter'), /\\break/);
  assert.doesNotMatch(sectionDefs('letter'), /\\pageBreak/);
  // A Letter part breaks pages only between songs; the full score may break anywhere.
  assert.match(sectionDefs('letter'), /page-break-permission = ##f/);
  assert.match(sectionDefs('letter'), /page-break-permission = #'allow/);
  assert.doesNotMatch(sectionDefs('score'), /page-break-permission/);
  assert.match(sectionDefs('score'), /\\break/);
  assert.match(sectionDefs('lyre'), /\\pageBreak/);
  assert.doesNotMatch(sectionDefs('midi'), /break|sectionLabel/);
});

test('splitPianoStaves gives each staff of a part its own Staff', () => {
  const ly = `\\score { << \\new PianoStaff << \\set PianoStaff.instrumentName = "Flutes 1 & 2"
 \\context Staff = "1" << \\context Voice = "v1" { \\voiceOne \\A } \\context Voice = "v2" { \\voiceTwo \\B } >>
 \\context Staff = "2" << \\context Voice = "v5" { \\C } >> >> >> }`;
  const out = splitPianoStaves(ly);
  assert.doesNotMatch(out, /PianoStaff/);
  assert.equal(out.match(/\\new Staff/g).length, 2);
  assert.match(out, /\\set Staff\.instrumentName = "Flutes 1 & 2"/);
});

test('readParts tells a player\'s extract staff from an independent one', () => {
  const n = (staff, step) => `<note><pitch><step>${step}</step><octave>4</octave></pitch><duration>1</duration><voice>1</voice><staff>${staff}</staff></note>`;
  const xml = `<score-partwise><part-list><score-part id="P1"><part-name>Flutes 1 &amp;amp; 2</part-name></score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>3</staves></attributes>${n(1, 'C')}${n(1, 'E')}<backup><duration>2</duration></backup>${n(2, 'C')}${n(2, 'E')}<backup><duration>2</duration></backup>${n(3, 'A')}${n(3, 'B')}</measure></part></score-partwise>`;
  const [p] = readParts(xml);
  assert.equal(p.name, 'Flutes 1 & 2');
  assert.deepEqual(p.extraStaves.map((e) => e.extract), [true, false]);
});

test('part names and slugs for shared staves and orchestral parts', () => {
  const two = [{ extract: true }, { extract: true }];
  assert.equal(extraStaffName('Trumpets 1 & 2 in Bb', 2, two), 'Trumpet 1 in Bb');
  assert.equal(extraStaffName('Trumpets 1 & 2 in Bb', 3, two), 'Trumpet 2 in Bb');
  assert.equal(extraStaffName('Violins 2', 2, [{ extract: false }]), 'Violins 2 (staff 2)');
  assert.equal(partSlug('Clarinets 1 & 2 in Bb', 0), 'clarinet-bflat-part1-2');
  assert.equal(partSlug('Clarinet 2 in Bb', 0), 'clarinet-bflat-part2');
  assert.equal(partSlug('Bass Clarinet in Bb', 0), 'bass-cl');
  assert.equal(detectInstrument('Horns 1 & 2 in F')?.slug, 'french-horn');
  assert.deepEqual(detectPartNumbers('Trumpet 2 in Bb'), [2]);
});

test('NOT_IN_BAND: orchestral instruments get no part of their own', () => {
  for (const n of ['Violins 1', 'Violas', 'Violoncellos', 'Contrabasses', 'Oboe', 'Bassoon', 'Bass Clarinet in Bb', 'Timpani']) assert.match(n, NOT_IN_BAND, n);
  for (const n of ['Trumpet 1 in Bb', 'Tuba', 'Clarinets 1 & 2 in Bb', 'Alto Saxophone 1', 'Trombone 2', 'Horn 1 in F', 'Drums', 'Flute 1', 'Euphonium']) assert.doesNotMatch(n, NOT_IN_BAND, n);
});
