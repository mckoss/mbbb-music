import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isTromboneSource, isAltoSaxSource, hornName, trumpetName, scanNotes, rangeFit, hornVoice, trumpetVoice, needsAltoHorn, ALTO_HORN_RANGE, HORN_FROM_TROMBONE, READ_AS, pickOctave, pitchMidi, readAsVoice, soundingPitch } from '../src/lilypond/derive.js';
import { planSong, fullScoreLy, midiLy } from '../src/lilypond/generate.js';


test('isTromboneSource picks tenor trombones only', () => {
  assert.equal(isTromboneSource('Trombone 1'), true);
  assert.equal(isTromboneSource('Tbn. 2'), true);
  assert.equal(isTromboneSource('Bass Trombone'), false);
  assert.equal(isTromboneSource('Trumpet in Bb'), false);
});

test('hornName keeps the part number', () => {
  assert.equal(hornName('Trombone 2'), 'Alto Horn E♭ (from Trombone 2)');
  assert.equal(hornName('Trombone'), 'Alto Horn E♭ (from Trombone)');
});

test('scanNotes skips the key tonic, strings and markup; reads bars and cues', () => {
  const t = scanNotes(String.raw`\key f \major | % 1
  c4 ^"a b c" d4 \markup { e } r4 e,4 | % 2
  \mbbbCue g4 a\rest bes'4`);
  const pitches = t.filter((x) => x.type === 'pitch');
  assert.deepEqual(pitches.map((p) => p.midi), [48, 50, 40, 55, 70]);
  assert.deepEqual(pitches.map((p) => p.bar), [1, 1, 1, 2, 2]);
  assert.deepEqual(pitches.map((p) => p.cue), [false, false, false, true, false]);
  assert.equal(t.filter((x) => x.type === 'rest').length, 2);
});

test('rangeFit moves a low phrase up an octave and reports its bars', () => {
  // c, (36) + 9 = 45, below G3 (55); up an octave = 57, in range.
  const body = String.raw`{ | % 1
  c,4 d,4 e,2 | % 2
  r1 | % 3
  c4 d4 e2 }`;
  const fit = rangeFit(body, { interval: HORN_FROM_TROMBONE, range: ALTO_HORN_RANGE });
  assert.deepEqual(fit.moved, [{ from: 1, to: 1, octaves: 1 }]);
  assert.equal(fit.outOfRange, 0);
  assert.match(fit.text, /c4 d4 e2 \| % 2/);
  assert.match(fit.text, /r1 \| % 3\n  c4 d4 e2/);
});

test('hornVoice transposes to E-flat in treble clef', () => {
  const v = hornVoice('PartPOneVoiceOne', String.raw`PartPOneVoiceOne = { \clef "bass" \key c \major c4 d4 e2 }`);
  assert.equal(v.name, 'AltoHornPartPOneVoiceOne');
  assert.match(v.text, /^AltoHornPartPOneVoiceOne = \\transpose es c' \{ \\clef "treble"/);
});

const CONVERTED = String.raw`\version "2.24.3"
\header { title = "Untitled score" }
PartPOneVoiceOne =  {
    \clef "bass" \time 4/4 \key c \major | % 1
    c4 d4 e2 | % 2
    }

PartPTwoVoiceOne =  {
    \clef "treble" \time 4/4 \key c \major | % 1
    c''4 d''4 e''2 | % 2
    }

\score {
    <<
        \new Staff
        <<
            \set Staff.instrumentName = "Trombone 1"
            \set Staff.midiInstrument = "trombone"
            \context Staff <<
                \context Voice = "PartPOneVoiceOne" {  \PartPOneVoiceOne }
                >>
            >>
        \new Staff
        <<
            \set Staff.instrumentName = "Trumpet in B"
            \set Staff.midiInstrument = "trumpet"
            \context Staff <<
                \context Voice = "PartPTwoVoiceOne" {  \PartPTwoVoiceOne }
                >>
            >>
        >>
    \layout {}
    }
`;
const PARTS = [
  { id: 'P1', name: 'Trombone 1', unpitched: false, drumMap: {}, staffLines: null },
  { id: 'P2', name: 'Trumpet in Bb', unpitched: false, drumMap: {}, staffLines: null },
];

test('planSong adds an alto horn part from each trombone, outside the score and MIDI', () => {
  const plain = planSong(CONVERTED, PARTS);
  assert.equal(plain.parts.length, 2);
  const src = planSong(CONVERTED, PARTS, { altoHorn: true });
  assert.equal(src.parts.length, 3);
  const horn = src.parts.find((p) => p.derivedFrom);
  assert.equal(horn.derivedFrom, 'Trombone 1');
  assert.match(horn.slug, /^alto-horn-eflat-from-trombone/);
  assert.match(horn.staff, /AltoHornPartPOneVoiceOne/);
  assert.match(horn.staff, /french horn/);
  assert.doesNotMatch(fullScoreLy(src), /\\AltoHornPartPOneVoiceOne/);
  assert.doesNotMatch(midiLy(src), /\\AltoHornPartPOneVoiceOne/);
});

test('needsAltoHorn is false only when a non-LilyPond horn part exists', () => {
  assert.equal(needsAltoHorn({ parts: [{ instrumentSlug: 'trombone', source: 'scores' }] }), true);
  assert.equal(needsAltoHorn({ parts: [{ instrumentSlug: 'alto-horn', source: 'lilypond' }] }), true);
  assert.equal(needsAltoHorn({ parts: [{ instrumentSlug: 'alto-horn', source: 'scores' }] }), false);
});

test('needsAltoHorn counts a band horn part an earlier build masked', () => {
  assert.equal(needsAltoHorn({ parts: [], masked: [{ instrumentSlug: 'alto-horn', source: 'scores' }] }), false);
});

test('a horn part from a trombone lands in the catalog as alto horn, and the trombone stays', async () => {
  const { lilypondEntries, LILYPOND_SOURCE } = await import('../src/lilypond/catalog-entries.js');
  const { buildCatalog } = await import('../src/sync/catalog.js');
  const manifest = {
    files: lilypondEntries({
      songs: {
        song: {
          title: 'Song',
          outputs: [
            { sha256: 'h1', name: 'song-alto-horn-eflat-from-trombone-part1-letter.pdf' },
            { sha256: 't1', name: 'song-trombone-part1-letter.pdf' },
          ],
        },
      },
    }),
  };
  const cat = buildCatalog(manifest, [LILYPOND_SOURCE], [], [], [LILYPOND_SOURCE]);
  const song = cat.tunes.find((t) => t.slug === 'song');
  const bySha = Object.fromEntries(song.parts.map((p) => [p.sha256, p.instrumentSlug]));
  assert.deepEqual(bySha, { h1: 'alto-horn', t1: 'trombone' });
});


test('scanNotes reads the short Dutch names for E-flat and A-flat', () => {
  const t = scanNotes(String.raw`es1 as8 ees4 bes,16 aeses2 \transposition es c''4`).filter((x) => x.type === 'pitch');
  assert.deepEqual(t.map((p) => p.midi), [51, 56, 51, 46, 55, 72]);
});

test('rangeFit moves E-flat and A-flat notes with their phrase', () => {
  const fit = rangeFit('{ es,4 as,4 c,2 }', { interval: HORN_FROM_TROMBONE, range: ALTO_HORN_RANGE });
  assert.equal(fit.text, '{ es4 as4 c2 }');
});

test('trumpetVoice reads an alto sax part a fifth lower, without its transposition', () => {
  assert.equal(isAltoSaxSource('Alto Sax 2'), true);
  assert.equal(isAltoSaxSource('Tenor Sax'), false);
  assert.equal(trumpetName('Alto Sax 1'), 'Alto Sax 1 for Trumpet B♭');
  const v = trumpetVoice('PartPThreeVoiceOne', String.raw`PartPThreeVoiceOne = { \transposition es \clef "treble" \key f \major a'4 c''2. }`);
  assert.equal(v.name, 'TrumpetPartPThreeVoiceOne');
  assert.match(v.text, /^TrumpetPartPThreeVoiceOne = \\transpose c' f \{/);
  assert.doesNotMatch(v.text, /\\transposition/);
  assert.deepEqual(v.moved, []);
});

const SAX = CONVERTED.replace('\\clef "bass"', '\\transposition es \\clef "treble"')
  .replace('c4 d4 e2', "a'4 c''4 d''2")
  .replace('"Trombone 1"', '"Alto Sax 1"')
  .replace('"trombone"', '"alto sax"');
const SAX_PARTS = [{ ...PARTS[0], name: 'Alto Sax 1' }, PARTS[1]];

test('planSong adds a trumpet transposition of each alto sax part', () => {
  const src = planSong(SAX, SAX_PARTS, { saxTrumpet: true });
  const tx = src.parts.find((p) => p.transposition);
  assert.deepEqual(tx.transposition, { from: 'alto-sax', to: 'trumpet', partNumber: 1 });
  assert.equal(tx.slug, 'alto-sax-part1-for-trumpet-bflat');
  assert.match(tx.staff, /ForTrumpetPartPOneVoiceOne/);
  assert.match(src.vars.get('ForTrumpetPartPOneVoiceOne'), /= \\transpose bes es \{/);
  assert.doesNotMatch(fullScoreLy(src), /\\ForTrumpetPartPOneVoiceOne/);
  assert.equal(planSong(SAX, SAX_PARTS).parts.length, 2, 'off unless asked');
});

test('a transposition is catalogued beside its part, not as a trumpet part', async () => {
  const { lilypondEntries, LILYPOND_SOURCE } = await import('../src/lilypond/catalog-entries.js');
  const { buildCatalog } = await import('../src/sync/catalog.js');
  const tx = { from: 'alto-sax', to: 'trumpet', partNumber: 1 };
  const manifest = {
    files: lilypondEntries({
      songs: {
        song: {
          title: 'Song',
          outputs: [
            { sha256: 's1', name: 'song-alto-sax-part1-letter.pdf', kind: 'part', format: 'letter' },
            { sha256: 'x1', name: 'song-alto-sax-part1-for-trumpet-bflat-letter.pdf', kind: 'part', format: 'letter', transposition: tx },
            { sha256: 'x2', name: 'song-alto-sax-part1-for-trumpet-bflat-lyre.pdf', kind: 'part', format: 'lyre', transposition: tx },
          ],
        },
      },
    }),
  };
  const cat = buildCatalog(manifest, [LILYPOND_SOURCE], [], [], [LILYPOND_SOURCE]);
  const song = cat.tunes.find((t) => t.slug === 'song');
  assert.deepEqual(song.parts.map((p) => p.sha256), ['s1']);
  assert.deepEqual(
    song.transpositions.map((x) => [x.sha256, x.from, x.to, x.partNumber, x.format]).sort(),
    [['x1', 'alto-sax', 'trumpet', 1, 'letter'], ['x2', 'alto-sax', 'trumpet', 1, 'lyre']],
  );

  const { transpositionsFor } = await import('../src/lib/resolve.ts');
  const sax = song.parts[0];
  assert.deepEqual(transpositionsFor(song, sax, 'lyre').map((x) => x.sha256), ['x2']);
  assert.deepEqual(transpositionsFor(song, { ...sax, partNumber: 2 }, 'letter'), []);
  assert.deepEqual(transpositionsFor(song, { instrumentSlug: 'trumpet', partNumber: 1 }, 'letter'), []);
  // A band PDF with no part number still finds the song's only transposition.
  assert.deepEqual(transpositionsFor(song, { instrumentSlug: 'alto-sax', partNumber: null }, 'letter').map((x) => x.sha256), ['x1']);

  const { buildAssetIndex } = await import('../src/lib/asset-urls.ts');
  const idx = buildAssetIndex({ tunes: [song] });
  assert.equal(idx.bySha.get('x1'), 'score/song/alto-sax-part1-for-trumpet.pdf');
  assert.equal(idx.bySha.get('x2'), 'score/song/alto-sax-part1-for-trumpet-lyre.pdf');
});

test("soundingPitch reads a voice's transposition; none means concert pitch", () => {
  assert.equal(soundingPitch(String.raw`X = { \transposition bes, \clef "treble" c'4 }`), 'bes,');
  assert.equal(soundingPitch(String.raw`X = { \clef "bass" c4 }`), "c'");
  assert.equal(pitchMidi("c'"), 60);
  assert.equal(pitchMidi('bes,'), 46);
});

test("readAsVoice transposes by the two instruments' pitches and takes the target's clef", () => {
  // alto sax (sounds E♭ below) for trumpet (sounds B♭ below): a fifth lower
  const sax = String.raw`V = { \transposition es \clef "treble" \key f \major a'4 c''2. }`;
  const tp = readAsVoice('ForTrumpet', 'V', sax, { to: 'trumpet', source: 'es', octave: 0, fit: true });
  assert.match(tp.text, /^ForTrumpetV = \\transpose bes es \{ +\\clef "treble"/);
  assert.doesNotMatch(tp.text, /\\transposition/);
  // trumpet for trombone: concert pitch, bass clef, an octave down to sit on the staff
  const trumpet = String.raw`V = { \transposition bes \clef "treble" c''4 d''4 e''2 }`;
  const k = pickOctave([trumpet.slice(trumpet.indexOf('{'))], pitchMidi('bes') - pitchMidi(READ_AS.trombone.pitch), READ_AS.trombone.range);
  assert.equal(k, -1);
  const tb = readAsVoice('ForTrombone', 'V', trumpet, { to: 'trombone', source: 'bes', octave: k, fit: true });
  assert.match(tb.text, /^ForTromboneV = \\transpose c' bes, \{ +\\clef "bass"/);
  assert.equal(tb.outOfRange, 0);
});

test('pickOctave keeps a part that already fits and moves one that does not', () => {
  const range = { low: 54, high: 81 };
  assert.equal(pickOctave(["{ c'4 g'4 c''2 }"], 0, range), 0);
  assert.equal(pickOctave(['{ c,4 g,4 c2 }'], 0, range), 2);
  assert.equal(pickOctave(["{ c''''4 }"], 0, range), -2);
  assert.equal(pickOctave(['{ r1 }'], 0, range), 0);
});

test('planSong makes the readings asked for, by instrument and part number', () => {
  const src = planSong(SAX, SAX_PARTS, { readAs: [{ from: 'alto-sax', partNumber: 1, to: 'tenor-sax' }, { from: 'alto-sax', partNumber: 2, to: 'trumpet' }, { from: 'alto-sax', partNumber: 1, to: 'alto-sax' }] });
  const made = src.parts.filter((p) => p.transposition);
  assert.equal(made.length, 1, 'no part 2, and no reading for its own instrument');
  assert.deepEqual(made[0].transposition, { from: 'alto-sax', to: 'tenor-sax', partNumber: 1 });
  assert.equal(made[0].name, 'Alto Sax 1 for Tenor saxophone B♭');
  assert.equal(made[0].slug, 'alto-sax-part1-for-tenor-sax-bflat');
  // a tenor sounds an octave below a trumpet: written a fourth above the alto part
  assert.match(src.vars.get('ForTenorSaxPartPOneVoiceOne'), /= \\transpose bes, es \{/);
});

test("a player's octave moves the whole part and is recorded", () => {
  const src = planSong(SAX, SAX_PARTS, { readAs: [{ from: 'alto-sax', partNumber: 1, to: 'trumpet', octave: 1 }] });
  const up = src.parts.find((p) => p.transposition);
  assert.deepEqual(up.transposition, { from: 'alto-sax', to: 'trumpet', partNumber: 1, octave: 1 });
  assert.deepEqual(up.moved, []);
  assert.match(src.vars.get('ForTrumpetPartPOneVoiceOne'), /= \\transpose bes es' \{/);
});
