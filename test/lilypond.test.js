import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { matchClose, topLevelBlocks, musicVariables, staves, parseConverted, midiTempo } from '../src/lilypond/lyparse.js';
import { keyNone, layoutBreaks, drumify, drumStaff, nameMarkup, setInstrumentName, drumFamily, drumNamer, GM_DRUM_NAMES } from '../src/lilypond/fixups.js';
import { readParts, readTitle, fixRests } from '../src/lilypond/musicxml.js';
import { planSong, partSlug, fullScoreLy, partLy, midiLy, scoreStaffSize, spacingFor } from '../src/lilypond/generate.js';
import { parseMidi, compareMidi } from '../src/lilypond/midi.js';
import { barProblems } from '../src/lilypond/pipeline.js';
import { lilypondEntries, outputType, LILYPOND_SOURCE } from '../src/lilypond/catalog-entries.js';
import { buildCatalog } from '../src/sync/catalog.js';
import { majorVersion } from '../src/scores/musescore.js';

// A synthetic musicxml2ly-shaped conversion: one trumpet and one snare drum on
// a one-line (Rhythmic) staff, with the quirks the fixups exist for.
const CONVERTED = String.raw`\version "2.24.3"
\include "articulate.ly"
otherdynamics = #(make-dynamic-script "other-dynamics")
\header {
    title =  "Untitled score"
    composer =  "A. Arranger"
    }
#(set-global-staff-size 10.5)
\paper { paper-width = 21.59\cm }
PartPOneVoiceOne =  {
    \clef "treble" \time 4/4 \key d \major | % 1
    d''4 ^"Peppy!" e''4 fis''2 \pageBreak | % 2
    R1*3 | % 5
    }

PartPTwoVoiceOne =  {
    \clef "percussion" \time 4/4 \key c \none | % 1
    c''8 c''8 r4 f'4 c''4 | % 2
    R1*3 | % 5
    }


% The score definition
\score {
    <<
        \new Staff
        <<
            \set Staff.instrumentName = "Trumpet in B"
            \set Staff.midiInstrument = "trumpet"
            \context Staff <<
                \context Voice = "PartPOneVoiceOne" {  \PartPOneVoiceOne }
                >>
            >>
        \new RhythmicStaff
        <<
            \set RhythmicStaff.instrumentName = "Snare Drum"
            \context RhythmicStaff <<
                \context Voice = "PartPTwoVoiceOne" {  \PartPTwoVoiceOne }
                >>
            >>
        >>
    \layout {}
    }
\score {
    \unfoldRepeats \articulate {
    << \new Staff << \context Voice = "PartPOneVoiceOne" { \PartPOneVoiceOne } >> >>
    }
    \midi {\tempo 4 = 120 }
    }
`;

const PARTS = [
  { id: 'P1', name: 'Trumpet in Bb', unpitched: false, drumMap: {}, staffLines: null },
  { id: 'P2', name: 'Snare Drum', unpitched: true, drumMap: { c5: 38, f4: 37 }, staffLines: 1 },
];

test('matchClose skips strings and comments', () => {
  const t = '{ "}" % }\n { a } }';
  assert.equal(matchClose(t, 0, '{', '}'), t.length);
  assert.equal(matchClose('<< a << b >> >>', 0, '<<', '>>'), 15);
  assert.equal(matchClose('{ unbalanced', 0, '{', '}'), -1);
});

test('parseConverted finds variables, the layout score, staves and tempo', () => {
  const p = parseConverted(CONVERTED);
  assert.deepEqual([...p.variables.keys()], ['PartPOneVoiceOne', 'PartPTwoVoiceOne']);
  assert.equal(topLevelBlocks(CONVERTED, 'score').length, 2);
  assert.equal(p.staves.length, 2);
  assert.deepEqual(p.staves.map((s) => s.kind), ['Staff', 'RhythmicStaff']);
  assert.deepEqual(p.staves[1].voices, ['PartPTwoVoiceOne']);
  assert.equal(p.staves[0].name, 'Trumpet in B');
  assert.equal(p.tempo, '\\tempo 4 = 120');
  assert.equal(midiTempo('\\midi { }'), null);
  assert.equal(musicVariables('X = \\relative c\' { a b }').size, 1);
  // Chord symbols (a ChordNames context in the score) are variables too.
  assert.ok(musicVariables('PartPOneVoiceOneChords =  \\chordmode {\n  es1:5\n}\n').has('PartPOneVoiceOneChords'));
  assert.equal(staves('<< \\new Staff \\with { a = 1 } << x >> >>').length, 1);
});

test('fixups: key none and layout breaks are removed', () => {
  assert.equal(keyNone('\\clef "percussion" \\key c \\none | x'), '\\clef "percussion"  | x');
  assert.equal(layoutBreaks('a \\pageBreak b \\break c \\noBreak'), 'a  b  c ');
});

test('drumify maps staff positions to drum names in drummode', () => {
  const out = drumify('V =  {\n  \\clef "percussion" \\key c \\major c\'\'8 <c\'\' f\'>4 r4 ^"Hey" \\markup { e } }', { c5: 38, f4: 36 });
  assert.match(out, /^V = \\drummode \{/);
  assert.match(out, /acousticsnare8 <acousticsnare bassdrum>4 r4/);
  assert.match(out, /\^"Hey" \\markup \{ e \}/, 'strings and markup untouched');
  assert.doesNotMatch(out, /\\key/);
  // An unmapped position falls back to a snare.
  assert.match(drumify('V = { g\'4 }', {}), /acousticsnare4/);
});

test('drum families override non-GM marching-percussion numbers', () => {
  assert.equal(drumFamily('Marching Tenor Drums'), 'tenor');
  assert.equal(drumFamily('Snare Drum'), 'snare');
  assert.equal(drumFamily('Bass Drums'), 'bass');
  assert.equal(drumFamily('Cymbals'), 'cymbal');
  assert.equal(drumFamily('Drum Kit'), 'kit');
  assert.equal(drumNamer({ b4: 96 }, 'snare')('b4'), 'acousticsnare');
  assert.equal(drumNamer({ c5: 1, a4: 2, f4: 3 }, 'tenor')('c5'), 'hightom');
  assert.equal(drumNamer({ c5: 1, a4: 2, f4: 3 }, 'tenor')('f4'), 'lowmidtom');
  assert.equal(drumNamer({ e4: 35 }, 'kit')('e4'), GM_DRUM_NAMES[35]);
});

test('drumStaff turns a rhythmic staff into a one-line drum staff', () => {
  const s = drumStaff('\\new RhythmicStaff << \\set RhythmicStaff.instrumentName = "SD" \\context RhythmicStaff << \\context Voice = "V" { \\V } >> >>', { oneLine: true });
  assert.match(s, /^\\new DrumStaff \\with \{ \\override StaffSymbol\.line-count = #1 drumStyleTable = #percussion-style \}/);
  assert.match(s, /\\context DrumStaff/);
  assert.match(s, /\\context DrumVoice/);
  assert.match(s, /DrumStaff\.instrumentName/);
});

test('names print real accidentals', () => {
  assert.equal(nameMarkup('Alto Sax 1'), '"Alto Sax 1"');
  assert.equal(nameMarkup('Clarinet in Bb 2'), '\\markup { \\concat { "Clarinet in B" \\smaller \\flat " 2" } }');
  assert.match(setInstrumentName('\\set Staff.instrumentName = "Trumpet in B"', 'Trumpet in Bb'), /\\flat/);
});

test('readParts reads names, drum maps and one-line staves from MusicXML', () => {
  const xml = `<score-partwise><work><work-title>Untitled score</work-title></work><part-list>
    <score-part id="P1"><part-name>Trumpet in B&#9837;</part-name></score-part>
    <score-part id="P2"><part-name>Snare</part-name><score-instrument id="P2-I1"/>
      <midi-instrument id="P2-I1"><midi-unpitched>39</midi-unpitched></midi-instrument></score-part>
  </part-list>
  <part id="P1"><measure><note><pitch><step>D</step><octave>5</octave></pitch></note></measure></part>
  <part id="P2"><measure><attributes><staff-details><staff-lines>1</staff-lines></staff-details></attributes>
    <note><unpitched><display-step>C</display-step><display-octave>5</display-octave></unpitched><instrument id="P2-I1"/></note>
  </measure></part></score-partwise>`;
  const parts = readParts(xml);
  assert.equal(parts[0].name, 'Trumpet in B♭');
  assert.equal(parts[0].unpitched, false);
  assert.deepEqual(parts[1].drumMap, { c5: 38 });
  assert.equal(parts[1].staffLines, 1);
  assert.equal(readTitle(xml), null, 'MuseScore placeholder title is ignored');
  assert.equal(readTitle('<work-title>Synthetic Song</work-title>'), 'Synthetic Song');
});

test('partSlug matches the catalog part naming', () => {
  assert.equal(partSlug('Trumpet in Bb 2', 0), 'trumpet-bflat-part2');
  assert.equal(partSlug('Snare Drum', 3), 'drums-snare');
  assert.equal(partSlug('Accordion', 4), 'accordion');
});

test('planSong applies the fixups and plans every part', () => {
  const src = planSong(CONVERTED, PARTS);
  assert.deepEqual(src.parts.map((p) => p.slug), ['trumpet-bflat', 'drums-snare']);
  assert.deepEqual(src.parts.map((p) => p.drums), [false, true]);
  assert.match(src.music, /PartPTwoVoiceOne = \\drummode/);
  assert.doesNotMatch(src.music, /\\pageBreak|\\key c \\none/);
  assert.match(src.parts[0].staff, /\\flat/, 'MusicXML name restores the flat');
  assert.equal(src.header.composer, 'A. Arranger');
  assert.equal(src.header.title, undefined, 'title comes from the catalog');

  const score = fullScoreLy(src, 'Song "Title"');
  assert.match(score, /title = "Song \\"Title\\""/);
  assert.match(score, /\\new DrumStaff/);
  const lyre = partLy(src, src.parts[0], 'Song', 'lyre');
  assert.match(lyre, /bottom-margin = 5\.75\\in/);
  assert.match(lyre, /\\compressMMRests/);
  assert.match(midiLy(src), /\\articulate \\unfoldRepeats/);
  assert.match(midiLy(src), /midiChannelMapping = #'instrument/);
  assert.equal(scoreStaffSize(2), 18);
  assert.equal(scoreStaffSize(20), 11);
});

/** A tiny type-1 MIDI file: one track per entry of [channel, [[beat, note], …]]. */
function midiFile(tracks, tpb = 96) {
  const bytes = [];
  const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const vlq = (n) => {
    const out = [n & 0x7f];
    while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
    return out;
  };
  bytes.push(...[0x4d, 0x54, 0x68, 0x64], ...u32(6), 0, 1, 0, tracks.length, (tpb >> 8) & 255, tpb & 255);
  for (const [ch, notes, name] of tracks) {
    const ev = [];
    const nameBytes = [...Buffer.from(name ?? '')];
    // A bogus delta on the name event, as LilyPond writes — must be ignored.
    ev.push(...vlq(5000), 0xff, 0x03, nameBytes.length, ...nameBytes);
    let t = 0;
    for (const [beat, note] of notes) {
      const tick = Math.round(beat * tpb);
      ev.push(...vlq(tick - t), 0x90 | ch, note, 80, 0, 0x80 | ch, note, 0);
      t = tick;
    }
    ev.push(0, 0xff, 0x2f, 0);
    bytes.push(0x4d, 0x54, 0x72, 0x6b, ...u32(ev.length), ...ev);
  }
  return new Uint8Array(bytes);
}

test('parseMidi and compareMidi score parts and drums', () => {
  const ref = parseMidi(midiFile([[0, [[0, 60], [1, 62], [2, 64]], 'Trumpet ♭'], [9, [[0, 38], [1, 38]], 'Snare']]));
  assert.equal(ref.tracks[0].name, 'Trumpet ♭');
  assert.equal(ref.tracks[0].notes[1].beat, 1, 'name-event delta does not shift time');
  const same = parseMidi(midiFile([[3, [[0, 60], [1, 62], [2, 64]]], [9, [[0, 42], [1, 42]]]], 384));
  const checks = compareMidi(ref, same);
  assert.deepEqual(checks.map((c) => c.match), [1, 1], 'drums compare timing only');
  const off = parseMidi(midiFile([[0, [[0, 60], [1, 61], [2, 64]]]]));
  assert.ok(compareMidi(ref, off)[0].match < 0.7);
});

test('lilypondEntries pins outputs to their song as a lilypond source', () => {
  const files = lilypondEntries({
    songs: { 'my-song': { title: 'My Song', builtAt: '2026-11-26T00:00:00Z', outputs: [{ sha256: 'aa', name: 'my-song-trumpet-bflat-letter.pdf' }, { sha256: 'bb', name: 'my-song.ly' }] } },
  });
  const e = files['lilypond:my-song:my-song-trumpet-bflat-letter.pdf'];
  assert.equal(e.sourceFolderLabel, LILYPOND_SOURCE);
  assert.equal(e.songTitleSlug, 'my-song');
  assert.equal(e.songAssigned, true);
  assert.equal(files['lilypond:my-song:my-song.ly'].assetType, 'file');
  assert.equal(outputType('x.mp3').assetType, 'mp3');
});

test('buildCatalog: a LilyPond build supersedes MuseScore-built and manual output', () => {
  const base = { status: 'synced', songTitle: 'Song', songTitleSlug: 'song' };
  const manifest = {
    files: {
      m1: { ...base, driveFileId: 'm1', sha256: 'm1', assetType: 'musescore', originalName: 'song.mscz', sourceFolderLabel: 'scores', originalFolder: 'Song' },
      p1: { ...base, driveFileId: 'p1', sha256: 'p1', assetType: 'pdf', originalName: 'Song-Trumpet.pdf', sourceFolderLabel: 'scores', originalFolder: 'Song' },
      g1: { ...base, driveFileId: 'g1', sha256: 'g1', assetType: 'pdf', originalName: 'song-trumpet-bflat-letter.pdf', sourceFolderLabel: 'generated', originalFolder: 'Song' },
      g2: { ...base, driveFileId: 'g2', sha256: 'g2', assetType: 'mp3', originalName: 'song-band.mp3', sourceFolderLabel: 'generated', originalFolder: 'Song' },
      ...lilypondEntries({ songs: { song: { title: 'Song', outputs: [{ sha256: 'l1', name: 'song-trumpet-bflat-letter.pdf' }, { sha256: 'l2', name: 'song-band.mp3' }] } } }),
    },
  };
  const cat = buildCatalog(manifest, ['scores', 'generated', LILYPOND_SOURCE], [], ['generated'], [LILYPOND_SOURCE]);
  const song = cat.tunes.find((t) => t.slug === 'song');
  assert.deepEqual(song.parts.map((p) => p.sha256), ['l1']);
  // Recordings are never masked: the LilyPond mix leads, the MuseScore mix stays selectable.
  assert.deepEqual(song.audio.map((a) => [a.sha256, Boolean(a.lilypond)]), [['l2', true], ['g2', false]]);
  assert.deepEqual(song.masked.map((m) => m.sha256).sort(), ['g1', 'p1']);
  assert.equal(song.musescore.length, 1, 'the master stays');

  // Without a LilyPond build the MuseScore-built set is still offered.
  const plain = buildCatalog({ files: { m1: manifest.files.m1, p1: manifest.files.p1, g1: manifest.files.g1 } }, ['scores', 'generated'], [], ['generated'], [LILYPOND_SOURCE]);
  assert.deepEqual(plain.tunes[0].parts.map((p) => p.sha256), ['g1']);
});

test('majorVersion ignores AppImage launcher noise', () => {
  assert.equal(majorVersion('/lib/libpipewire-0.3.so.0\nMuseScore4 4.7.7'), 4);
  assert.equal(majorVersion('4.5.2'), 4);
  assert.equal(majorVersion('nothing here'), null);
});

// End-to-end through the real tools, only where LilyPond is installed (the
// Railway image and the cloud dev container; CI skips it).
const hasLilypond = (() => {
  try {
    execFileSync('lilypond', ['--version'], { stdio: 'ignore' });
    execFileSync('musicxml2ly', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('synthetic MusicXML compiles to parts and MIDI with LilyPond', { skip: !hasLilypond && 'LilyPond not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-ly-test-'));
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0"><part-list>
  <score-part id="P1"><part-name>Trumpet in Bb</part-name><score-instrument id="P1-I1"><instrument-name>Trumpet</instrument-name></score-instrument><midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>57</midi-program></midi-instrument></score-part>
  <score-part id="P2"><part-name>Snare Drum</part-name><score-instrument id="P2-I1"><instrument-name>Snare</instrument-name></score-instrument><midi-instrument id="P2-I1"><midi-channel>10</midi-channel><midi-unpitched>39</midi-unpitched></midi-instrument></score-part>
</part-list>
<part id="P1"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef><transpose><diatonic>-1</diatonic><chromatic>-2</chromatic></transpose></attributes>
  <note><pitch><step>C</step><octave>5</octave></pitch><duration>2</duration><type>half</type></note>
  <note><pitch><step>D</step><octave>5</octave></pitch><duration>2</duration><type>half</type></note></measure>
<measure number="2"><note><pitch><step>E</step><octave>5</octave></pitch><duration>4</duration><type>whole</type></note></measure></part>
<part id="P2"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>percussion</sign></clef><staff-details><staff-lines>1</staff-lines></staff-details></attributes>
  <note><unpitched><display-step>E</display-step><display-octave>4</display-octave></unpitched><duration>1</duration><instrument id="P2-I1"/><type>quarter</type></note>
  <note><unpitched><display-step>E</display-step><display-octave>4</display-octave></unpitched><duration>1</duration><instrument id="P2-I1"/><type>quarter</type></note>
  <note><rest/><duration>2</duration><type>half</type></note></measure>
<measure number="2"><note><rest measure="yes"/><duration>4</duration></note></measure></part>
</score-partwise>`;
  writeFileSync(join(dir, 's.musicxml'), xml);
  execFileSync('musicxml2ly', ['--absolute', '--midi', '-o', join(dir, 'c.ly'), join(dir, 's.musicxml')], { stdio: 'ignore' });
  const src = planSong(readFileSync(join(dir, 'c.ly'), 'utf8'), readParts(xml));
  assert.equal(src.parts.length, 2);
  writeFileSync(join(dir, 'snare.ly'), partLy(src, src.parts[1], 'Test', 'lyre'));
  writeFileSync(join(dir, 'band.ly'), midiLy(src));
  execFileSync('lilypond', ['-o', 'snare', 'snare.ly'], { cwd: dir, stdio: 'ignore' });
  execFileSync('lilypond', ['-o', 'band', 'band.ly'], { cwd: dir, stdio: 'ignore' });
  assert.ok(existsSync(join(dir, 'snare.pdf')));
  const midi = parseMidi(readFileSync(join(dir, 'band.midi')));
  const drums = midi.tracks.find((t) => t.notes.every((n) => n.channel === 9));
  assert.ok(drums && drums.notes.length === 2, 'the snare plays on the drum channel');
  assert.ok(midi.tracks.some((t) => t.notes.some((n) => n.note === 70)), 'trumpet sounds concert B♭ for written C');
});

test('readSwing and midiLy apply the score swing to audio', async () => {
  const { readSwing } = await import('../src/lilypond/musicxml.js');
  const xml = '<sound><swing><first>5</first><second>3</second><swing-type>eighth</swing-type></swing></sound>';
  assert.deepEqual(readSwing(xml), { first: 5, second: 3, unit: 8 });
  assert.equal(readSwing('<swing><straight/></swing>'), null);
  const src = { ...planSong(CONVERTED, PARTS), swing: readSwing(xml) };
  assert.match(midiLy(src), /\\include "swing\.ly"/);
  assert.match(midiLy(src), /\\articulate \\applySwing 8 #'\(5 3\) \\unfoldRepeats/);
  assert.doesNotMatch(midiLy(planSong(CONVERTED, PARTS)), /applySwing/);
});

test('compareMidi tolerates small onset differences such as swing ratios', () => {
  const ref = parseMidi(midiFile([[0, [[0, 60], [0.604, 62], [1, 64], [1.604, 65]]]]));
  const swung = parseMidi(midiFile([[0, [[0, 60], [0.625, 62], [1, 64], [1.625, 65]]]]));
  const straight = parseMidi(midiFile([[0, [[0, 60], [0.5, 62], [1, 64], [1.5, 65]]]]));
  assert.equal(compareMidi(ref, swung)[0].match, 1);
  assert.equal(compareMidi(ref, straight)[0].match, 0.5);
});

test('mergeRests joins whole-bar rests split at page breaks, but not across marks', async () => {
  const { mergeRests } = await import('../src/lilypond/fixups.js');
  assert.equal(mergeRests('\\time 4/4  R1*2  | % 4\n    R1*3  | % 7\n    R1*4  | % 11\n    r2'), '\\time 4/4  R1*9  | % 11\n    r2');
  assert.equal(mergeRests('R1 | R1 | R1 |'), 'R1*3 |');
  assert.equal(mergeRests('R2. | R2. |'), 'R2.*2 |');
  assert.equal(mergeRests('R1*2 | \\mark \\default R1*3 |'), 'R1*2 | \\mark \\default R1*3 |', 'a rehearsal mark keeps rests apart');
  assert.equal(mergeRests('R1*2 | R2*2 |'), 'R1*2 | R2*2 |', 'different bar lengths stay apart');
  assert.equal(mergeRests('R1*3/4 R1*3/4'), 'R1*3/4 R1*3/4', 'scaled rests are left alone');
  const src = planSong(CONVERTED, PARTS);
  assert.match(partLy(src, src.parts[0], 'S', 'letter'), /MultiMeasureRest\.expand-limit = #1/);
});

test('LilyPond sources leave titles to the app stamp', () => {
  const src = planSong(CONVERTED, PARTS);
  for (const ly of [partLy(src, src.parts[0], 'S', 'letter'), partLy(src, src.parts[0], 'S', 'lyre'), fullScoreLy(src, 'S')]) {
    assert.match(ly, /bookTitleMarkup = ##f/);
    assert.match(ly, /oddFooterMarkup = ##f/);
    assert.match(ly, /print-page-number = ##f/);
  }
  assert.match(partLy(src, src.parts[0], 'S', 'letter'), /top-margin = 1\.0\\in/);
  assert.match(partLy(src, src.parts[0], 'S', 'lyre'), /top-margin = 0\.5\\in/);
});

test('markCues tags cue notes with the cue notehead colour, and only them', async () => {
  const { markCues, CUE_COLOR } = await import('../src/lilypond/musicxml.js');
  const xml = [
    '<note><cue/><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><type>quarter</type><stem>up</stem><beam number="1">begin</beam></note>',
    '<note><cue/><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration><type>quarter</type><notehead color="#FF0000" filled="yes">x</notehead></note>',
    '<note><cue/><pitch><step>E</step><octave>5</octave></pitch><duration>1</duration><type>quarter</type><notations><tied type="start"/></notations></note>',
    '<note><pitch><step>F</step><octave>5</octave></pitch><duration>1</duration><type>quarter</type></note>',
  ].join('');
  const out = markCues(xml);
  const notes = [...out.matchAll(/<note>[\s\S]*?<\/note>/g)].map((m) => m[0]);
  assert.match(notes[0], new RegExp(`</stem><notehead color="${CUE_COLOR}">normal</notehead><beam`));
  assert.match(notes[1], new RegExp(`<notehead color="${CUE_COLOR}" filled="yes">x</notehead>`));
  assert.match(notes[2], new RegExp(`<notehead color="${CUE_COLOR}">normal</notehead><notations>`));
  assert.doesNotMatch(notes[3], /notehead/);
});

test('cueNotes turns the cue colour tag into \\mbbbCue after any stem command', async () => {
  const { cueNotes } = await import('../src/lilypond/fixups.js');
  const ly = String.raw`f'4 \once \override
    NoteHead.color = #(rgb-color 0.046875 0.046875
    0.046875) \stemUp g'8 [ \once \override NoteHead.color = #(rgb-color 0.046875 0.046875 0.046875) a'8 ]
    \once \override NoteHead.color = #(rgb-color 1.0 0.0 0.0) b'4`;
  assert.equal(
    cueNotes(ly),
    String.raw`f'4 \stemUp \mbbbCue g'8 [ \mbbbCue a'8 ]
    \once \override NoteHead.color = #(rgb-color 1.0 0.0 0.0) b'4`,
  );
});

test('leadingGrace gives every other voice a silent grace when one opens with a grace note', async () => {
  const { leadingGrace } = await import('../src/lilypond/fixups.js');
  const ly = [
    String.raw`PartPOneVoiceOne = { \clef "treble" \numericTimeSignature\time 4/4 \key f \major \transposition bes | % 1`,
    String.raw`  \grace { b8 } c'4 r4 ^\markup{ \italic {a tempo} } | % 2`,
    String.raw`  c'1 }`,
    String.raw`PartPTwoVoiceOne = { \clef "treble" \time 4/4 \key f \major | % 1`,
    String.raw`  \stemUp c'4 c'4 c'4 c'4 | % 2`,
    String.raw`  c'1 }`,
    String.raw`PartPThreeVoiceOne = { \repeat volta 2 { \clef "bass" \time 4/4 \key f \major | % 1`,
    String.raw`  R1*4 } }`,
    String.raw`PartPFourVoiceOne = { \clef "treble" \time 4/4 | % 1`,
    String.raw`  \acciaccatura { d'16 e'16 } f'4 \grace { g'8 } a'2. }`,
    String.raw`PartPFourVoiceOneLyrics = \lyricmode { la la }`,
    String.raw`PartPFiveVoiceOne = { | % 1`,
    String.raw`  \mbbbCue d'4 d'4 d'2 }`,
  ].join('\n');
  const out = leadingGrace(ly);
  // The voices that open with a grace are left alone; the lyrics too.
  assert.match(out, /% 1\n {2}\\grace \{ b8 \} c'4 r4/);
  assert.match(out, /% 1\n {2}\\acciaccatura \{ d'16 e'16 \} f'4/);
  assert.match(out, /Lyrics = \\lyricmode \{ la la \}\n/);
  // Every other voice gets a skip as long as the longest leading grace (an
  // eighth), before its first note and any stem or cue command before that.
  assert.match(out, /% 1\n {2}\\grace \{ s8 \} \\stemUp c'4 c'4/);
  assert.match(out, /% 1\n {2}\\grace \{ s8 \} R1\*4 \} \}/);
  assert.match(out, /% 1\n {2}\\grace \{ s8 \} \\mbbbCue d'4 d'4/);
  // A grace later in the music is not a leading one.
  const later = ly.replace(/\\grace \{ b8 \} /, '').replace(/\\acciaccatura \{ d'16 e'16 \} /, '');
  assert.equal(leadingGrace(later), later);
  // A dotted leading grace gives a dotted skip.
  assert.match(leadingGrace(ly.replace('\\grace { b8 }', '\\grace { b16 c16 d16 }')), /\\grace \{ s8\. \} \\stemUp/);
});

test('drumify writes a staff-positioned rest as a plain rest', () => {
  const out = drumify(String.raw`PartPTwoVoiceOne = { c''4 c''2 \rest f'4 | c''1*3/4 \rest }`, { c5: 38, f4: 36 });
  assert.match(out, /acousticsnare4 r2 bassdrum4 \| r1\*3\/4 \}/);
});

test('cue notes print small and stay out of the MIDI', { skip: !hasLilypond && 'LilyPond not installed' }, async () => {
  const { markCues } = await import('../src/lilypond/musicxml.js');
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-ly-cue-'));
  // Bar 1: a real C, then a cue D, a cue grace E before a cue chord F+A.
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0"><part-list>
  <score-part id="P1"><part-name>Alto Saxophone</part-name><score-instrument id="P1-I1"><instrument-name>Alto Saxophone</instrument-name></score-instrument><midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>66</midi-program></midi-instrument></score-part>
</part-list>
<part id="P1"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
  <note><pitch><step>C</step><octave>5</octave></pitch><duration>1</duration><type>quarter</type></note>
  <note><cue/><pitch><step>D</step><octave>5</octave></pitch><duration>1</duration><type>quarter</type><stem>up</stem></note>
  <note><grace slash="yes"/><cue/><pitch><step>E</step><octave>5</octave></pitch><type>eighth</type><stem>up</stem></note>
  <note><cue/><pitch><step>F</step><octave>5</octave></pitch><duration>2</duration><type>half</type><stem>up</stem></note>
  <note><chord/><cue/><pitch><step>A</step><octave>5</octave></pitch><duration>2</duration><type>half</type><stem>up</stem></note></measure>
<measure number="2"><note><pitch><step>G</step><octave>5</octave></pitch><duration>4</duration><type>whole</type></note></measure></part>
</score-partwise>`;
  writeFileSync(join(dir, 's.musicxml'), markCues(xml));
  execFileSync('musicxml2ly', ['--absolute', '--midi', '-o', join(dir, 'c.ly'), join(dir, 's.musicxml')], { stdio: 'ignore' });
  const src = planSong(readFileSync(join(dir, 'c.ly'), 'utf8'), readParts(xml));
  assert.doesNotMatch(src.music, /rgb-color/, 'every cue tag was rewritten');
  writeFileSync(join(dir, 'part.ly'), partLy(src, src.parts[0], 'Test', 'letter'));
  writeFileSync(join(dir, 'band.ly'), midiLy(src));
  execFileSync('lilypond', ['-o', 'part', 'part.ly'], { cwd: dir, stdio: 'ignore' });
  execFileSync('lilypond', ['-o', 'band', 'band.ly'], { cwd: dir, stdio: 'ignore' });
  assert.ok(existsSync(join(dir, 'part.pdf')));
  const played = parseMidi(readFileSync(join(dir, 'band.midi'))).tracks.flatMap((t) => t.notes.map((n) => n.note));
  assert.deepEqual(played.sort(), [72, 79], 'only the real C and G sound');
});


test('a swung score plays swung, real-instrument MIDI', { skip: !hasLilypond && 'LilyPond not installed' }, async () => {
  const { readSwing } = await import('../src/lilypond/musicxml.js');
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-ly-swing-'));
  const eighths = (o) => ['C', 'D', 'E', 'F', 'G', 'A', 'B', 'C'].map((st) => `<note><pitch><step>${st}</step><octave>${o}</octave></pitch><duration>1</duration><type>eighth</type></note>`).join('');
  const part = (id, clef, o) => `<part id="${id}"><measure number="1"><attributes><divisions>2</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>${clef[0]}</sign><line>${clef[1]}</line></clef></attributes>
<direction><direction-type><words>Swing</words></direction-type><sound tempo="120"><swing><first>2</first><second>1</second><swing-type>eighth</swing-type></swing></sound></direction>${eighths(o)}</measure><measure number="2">${eighths(o)}</measure></part>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><part-list>
<score-part id="P1"><part-name>Trumpet in B♭</part-name></score-part><score-part id="P2"><part-name>Euphonium</part-name></score-part></part-list>
${part('P1', ['G', 2], 5)}${part('P2', ['F', 4], 3)}</score-partwise>`;
  writeFileSync(join(dir, 's.musicxml'), xml);
  execFileSync('musicxml2ly', ['--absolute', '--midi', '-o', join(dir, 'c.ly'), join(dir, 's.musicxml')], { stdio: 'ignore' });
  const src = { ...planSong(readFileSync(join(dir, 'c.ly'), 'utf8'), readParts(xml)), swing: readSwing(xml) };
  writeFileSync(join(dir, 'band.ly'), midiLy(src));
  execFileSync('lilypond', ['-o', 'band', 'band.ly'], { cwd: dir, stdio: 'ignore' });
  const bytes = readFileSync(join(dir, 'band.midi'));
  const tracks = parseMidi(bytes).tracks.filter((t) => t.notes.length);
  assert.equal(tracks.length, 2);
  for (const t of tracks) {
    // 2:1 swing: every off-beat eighth lands two-thirds through the beat.
    assert.deepEqual([...new Set(t.notes.map((n) => (n.beat % 1).toFixed(3)))].sort(), ['0.000', '0.667']);
  }
  // General MIDI program changes (0-based): trumpet 56, euphonium as trombone 57 — never piano.
  const programs = new Set();
  for (let i = 0; i < bytes.length - 1; i++) if ((bytes[i] & 0xf0) === 0xc0 && bytes[i + 1] < 128) programs.add(bytes[i + 1]);
  assert.deepEqual([...programs].sort(), [56, 57]);
});

// A bar musicxml2ly used to crash on: three quarters, then a typeless rest whose
// length (47 of 48 ticks) is no single note value.
const ODD_REST = (rest) => `<?xml version="1.0"?><score-partwise version="3.1"><part-list><score-part id="P1"><part-name>A</part-name></score-part></part-list><part id="P1">
<measure number="1"><attributes><divisions>48</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>${'<note><pitch><step>C</step><octave>5</octave></pitch><duration>48</duration><voice>1</voice><type>quarter</type></note>'.repeat(3)}${rest}</measure>
<measure number="2"><note><rest measure="yes"/><duration>192</duration><voice>1</voice></note></measure></part></score-partwise>`;

test('fixRests types odd rests and keeps full-bar rests', () => {
  const out = fixRests(ODD_REST('<note><rest measure="yes"/><duration>47</duration><voice>1</voice></note>'));
  const bar1 = out.match(/<measure number="1">[\s\S]*?<\/measure>/)[0];
  const rests = [...bar1.matchAll(/<note><rest\/><duration>(\d+)<\/duration><voice>1<\/voice><type>(\w+)<\/type>/g)];
  assert.deepEqual(rests.map((r) => r[2]), ['eighth', '32nd'], 'a dotted eighth and a dotted 32nd');
  assert.equal(rests.reduce((t, r) => t + Number(r[1]), 0), 47, 'timing is kept exactly');
  assert.match(out, /<measure number="2"><note><rest measure="yes"\/><duration>192<\/duration>/, 'a full-bar rest is left alone');
  assert.match(fixRests('<part><measure><note><duration>19.2</duration></note></measure></part>'), /<duration>19<\/duration>/);
});

test('musicxml2ly converts a bar with an odd typeless rest once fixed', { skip: !hasLilypond && 'LilyPond not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-fixrests-'));
  writeFileSync(join(dir, 'in.musicxml'), fixRests(ODD_REST('<note><rest/><duration>47</duration><voice>1</voice></note>')));
  execFileSync('musicxml2ly', ['--absolute', '-o', join(dir, 'out.ly'), join(dir, 'in.musicxml')], { stdio: 'ignore' });
  assert.ok(existsSync(join(dir, 'out.ly')));
});

test('parts from an OMR draft are kept for comparison, out of players\' parts', () => {
  const state = {
    songs: {
      song: {
        title: 'Song',
        origin: 'omr',
        outputs: [
          { sha256: 'd1', name: 'song-alto-sax-part1-letter.pdf', kind: 'part', format: 'letter' },
          { sha256: 'd2', name: 'song-score-letter.pdf', kind: 'score', format: 'letter' },
        ],
      },
    },
  };
  const base = { status: 'synced', songTitle: 'Song', songTitleSlug: 'song', sourceFolderLabel: 'scores', originalFolder: 'Song' };
  const manifest = {
    files: {
      p1: { ...base, driveFileId: 'p1', sha256: 'p1', assetType: 'pdf', originalName: 'Song-Alto Sax 1.pdf' },
      ...lilypondEntries(state),
    },
  };
  const cat = buildCatalog(manifest, ['scores', 'lilypond-omr', LILYPOND_SOURCE], [], [], [LILYPOND_SOURCE]);
  const song = cat.tunes.find((t) => t.slug === 'song');
  assert.deepEqual(song.parts.map((p) => p.sha256), ['p1'], 'players see only the band part');
  assert.deepEqual(song.draftParts.map((p) => [p.sha256, p.instrumentSlug, p.partNumber]), [['d1', 'alto-sax', 1]]);
  assert.deepEqual(song.masked, [], 'a draft masks nothing');
});

test('a published OMR draft replaces the band parts for players; the originals stay reachable', () => {
  const state = {
    songs: {
      song: {
        title: 'Song',
        origin: 'omr',
        published: { at: '2026-12-06T00:00:00Z', by: null },
        outputs: [
          { sha256: 'd1', name: 'song-alto-sax-part1-letter.pdf', kind: 'part', format: 'letter' },
          { sha256: 'd2', name: 'song-score-letter.pdf', kind: 'score', format: 'letter' },
        ],
      },
    },
  };
  assert.equal(lilypondEntries(state)['lilypond:song:song-score-letter.pdf'].sourceFolderLabel, LILYPOND_SOURCE);
  const base = { status: 'synced', songTitle: 'Song', songTitleSlug: 'song', sourceFolderLabel: 'scores', originalFolder: 'Song' };
  const manifest = {
    files: {
      p1: { ...base, driveFileId: 'p1', sha256: 'p1', assetType: 'pdf', originalName: 'Song-Alto Sax 1.pdf' },
      ...lilypondEntries(state),
    },
  };
  const cat = buildCatalog(manifest, ['scores', 'lilypond-omr', LILYPOND_SOURCE], [], [], [LILYPOND_SOURCE]);
  const song = cat.tunes.find((t) => t.slug === 'song');
  assert.deepEqual(song.parts.map((p) => p.sha256), ['d1'], 'players get the published part');
  assert.deepEqual(song.draftParts, []);
  assert.ok(song.masked.some((m) => m.sha256 === 'p1' && m.bucket === 'parts'), 'the band PDF stays as an older version');
});

test('sourceNote names the engraver version and where the master came from', async () => {
  const { sourceNote } = await import('../src/lilypond/pipeline.js');
  assert.equal(sourceNote('GNU LilyPond 2.24.3 (running Guile 3.0)', 'from MuseScore master'), 'LilyPond 2.24.3 · from MuseScore master');
  assert.equal(sourceNote('', 'from band PDFs (copyist + AI)'), 'LilyPond · from band PDFs (copyist + AI)');
  assert.equal(sourceNote('GNU LilyPond 2.24.3'), 'LilyPond 2.24.3');
});

test('stampCorners prints the source note before the date, and drops it on a crowded Lyre line', async () => {
  const { PDFDocument } = await import('pdf-lib');
  const { stampCorners } = await import('../src/scores/stamp.js');
  const { pdfPageText } = await import('../src/omr/pdf-text.js');
  const dir = mkdtempSync(join(tmpdir(), 'stamp-'));
  const blank = async (name, size) => {
    const doc = await PDFDocument.create();
    doc.addPage(size);
    const path = join(dir, name);
    writeFileSync(path, await doc.save());
    return path;
  };
  const text = async (path) => (await pdfPageText(path))[0].items.map((i) => i.text).join(' | ');
  const note = 'LilyPond 2.24.3 · from MuseScore master';
  const letter = await blank('letter.pdf', [612, 792]);
  await stampCorners(letter, { title: 'Song', header: 'Trumpet', date: 'Dec 6, 2026', note });
  assert.match(await text(letter), /LilyPond 2\.24\.3 · from MuseScore master · Dec 6, 2026/);
  const lyre = await blank('lyre.pdf', [504, 360]);
  await stampCorners(lyre, { header: 'A Very Long Song Title Indeed, Written Out For The Lyre Card - Alto Sax 1 for Trumpet', date: 'Dec 6, 2026', note, datePosition: 'topRight' });
  const lyreText = await text(lyre);
  assert.match(lyreText, /Dec 6, 2026/);
  assert.doesNotMatch(lyreText, /LilyPond/, 'the note gives way to a long Lyre header');
});

test('a part with lyrics engraves (score and part keep their \\lyricsto text)', { skip: !hasLilypond && 'LilyPond not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'mbbb-ly-lyrics-'));
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Trumpet</part-name></score-part><score-part id="P2"><part-name>Trombone</part-name></score-part></part-list>
<part id="P1"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>
<note><pitch><step>C</step><octave>5</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type><lyric number="1"><syllabic>single</syllabic><text>Solo</text></lyric></note></measure></part>
<part id="P2"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>
<note><pitch><step>C</step><octave>3</octave></pitch><duration>4</duration><voice>1</voice><type>whole</type></note></measure></part></score-partwise>`;
  writeFileSync(join(dir, 's.musicxml'), xml);
  execFileSync('musicxml2ly', ['--absolute', '--midi', '-o', join(dir, 'c.ly'), join(dir, 's.musicxml')], { stdio: 'ignore' });
  const converted = readFileSync(join(dir, 'c.ly'), 'utf8');
  assert.ok(musicVariables(converted).has('PartPOneVoiceOneLyricsOne'));
  const src = planSong(converted, readParts(xml));
  writeFileSync(join(dir, 'score.ly'), fullScoreLy(src, 'Test'));
  writeFileSync(join(dir, 'part.ly'), partLy(src, src.parts[0], 'Test', 'lyre'));
  execFileSync('lilypond', ['-o', 'score', 'score.ly'], { cwd: dir, stdio: 'ignore' });
  execFileSync('lilypond', ['-o', 'part', 'part.ly'], { cwd: dir, stdio: 'ignore' });
  assert.ok(existsSync(join(dir, 'score.pdf')) && existsSync(join(dir, 'part.pdf')));
});

test('a long Lyre header shrinks to fit the card', async () => {
  const { PDFDocument } = await import('pdf-lib');
  const { stampCorners } = await import('../src/scores/stamp.js');
  const { pdfPageText } = await import('../src/omr/pdf-text.js');
  const dir = mkdtempSync(join(tmpdir(), 'stamp-fit-'));
  const path = join(dir, 'l.pdf');
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  writeFileSync(path, await doc.save());
  const header = 'A Remarkably Long Song Title That Goes On And On - Alto Sax 1 for Trumpet Bb';
  await stampCorners(path, { header, headerSize: 13, topPad: 10, trim: { width: 504, height: 396 } });
  const item = (await pdfPageText(path))[0].items.find((i) => i.text.startsWith('A Remarkably'));
  assert.ok(item, 'header printed');
  const font = await (await PDFDocument.create()).embedFont('Helvetica-Bold');
  assert.ok(font.widthOfTextAtSize(header, 13) > 504 - 36, 'the test header really is too long at 13 pt');
  assert.ok(item.x >= 18 - 0.5);
});

test('spacingFor takes eighths as the spacing base only for music with 16ths or shorter', () => {
  assert.match(spacingFor("{ c'8 d'16 e'16 r4 }"), /common-shortest-duration = #\(ly:make-moment 1\/8\)/);
  assert.match(spacingFor("{ r16 e''32 }"), /common-shortest-duration/);
  assert.equal(spacingFor("{ c'4 d'8 r8 \\tuplet 3/2 { e'8 f' g' } \\time 3/16 c'2 }"), '');
});

test('barProblems reports the first bar-number drift, wrong-length bars and dropped marks', () => {
  const drift = "x.ly:68:17: warning: Bar number is 31; expected 30\n  c'16 ] r4 |\nx.ly:78:5: warning: Bar number is 41; expected 40\n";
  assert.deepEqual(barProblems(drift, 'Trumpet 2'), ['Trumpet 2: bar count off — LilyPond engraved bar 31 where bar 30 was expected, so a bar before it holds the wrong length (2 checks off).']);
  assert.match(barProblems('x.ly:9:3: warning: barcheck failed at: 1/2\n', 'Full score')[0], /Full score: 1 bar of the wrong length/);
  assert.match(barProblems("x.ly:101:5: warning: discarding event: `ad-hoc-mark-event'\n", 'Trombone')[0], /1 rehearsal mark dropped/);
  assert.deepEqual(barProblems('Processing `x.ly\'\nSuccess: compilation successfully completed\n', 'Trombone'), []);
});

test('systemWords turns system text into a tagged mark every part can print', async () => {
  const { systemWords, SYSTEM_TEXT_TAG } = await import('../src/lilypond/musicxml.js');
  const xml = `<measure number="14">
      <direction placement="above" system="only-top">
        <direction-type><words>accel.</words></direction-type>
        <direction-type><dashes type="start" number="1"/></direction-type>
      </direction>
      <note><rest/><duration>1</duration></note>
      <direction placement="above" system="only-top">
        <direction-type><dashes type="stop" number="1"/></direction-type>
        <offset sound="yes">-12</offset>
      </direction>
      <direction placement="above" system="only-top">
        <direction-type><words font-weight="bold">Swing</words></direction-type>
      </direction>
      <direction placement="above">
        <direction-type><words>Brass - Quintet</words></direction-type>
      </direction>
      <direction placement="above" system="only-top">
        <direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>140</per-minute></metronome></direction-type>
        <sound tempo="140"/>
      </direction>
    </measure>`;
  const out = systemWords(xml);
  assert.match(out, new RegExp(`<rehearsal>${SYSTEM_TEXT_TAG}i accel.</rehearsal>`), 'a tempo instruction, italic');
  assert.match(out, new RegExp(`<rehearsal>${SYSTEM_TEXT_TAG}b Swing</rehearsal>`), 'bold words stay bold');
  assert.doesNotMatch(out, /dashes/, 'the dashed line goes, start and stop');
  assert.match(out, /<words>Brass - Quintet<\/words>/, 'staff text is left alone');
  assert.match(out, /<metronome>/, 'a metronome mark is left alone');
  assert.equal((out.match(/<direction[ >]/g) ?? []).length, 4, 'the dashes-only direction is dropped');
  assert.ok(out.indexOf('MBBBSYSi accel.') < out.indexOf('<rest/>'), 'moved to the start of its bar, before the rest it followed');
  assert.ok(out.indexOf('MBBBSYSb Swing') < out.indexOf('<rest/>'));
});

test('systemText prints a tagged system mark as tempo text, not a boxed mark', async () => {
  const { systemText } = await import('../src/lilypond/fixups.js');
  assert.equal(systemText('r8 \\mark \\markup { \\box { MBBBSYSi accel. } } b\'8'), 'r8 \\tempo \\markup { \\normal-text \\italic { accel. } } b\'8');
  assert.equal(systemText('\\mark \\markup { \\box { MBBBSYSp a tempo } }'), '\\tempo \\markup { \\normal-text { a tempo } }');
  assert.equal(systemText('\\mark \\markup { \\box { MBBBSYSb Swing } }'), '\\tempo \\markup { { Swing } }');
  assert.equal(systemText('\\mark \\markup { \\box { A } }'), '\\mark \\markup { \\box { A } }', 'real rehearsal marks keep their box');
});
