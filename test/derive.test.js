import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isTromboneSource, hornName, scanNotes, rangeFit, hornVoice, needsAltoHorn, ALTO_HORN_RANGE, HORN_FROM_TROMBONE } from '../src/lilypond/derive.js';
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
