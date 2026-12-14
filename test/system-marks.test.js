import test from 'node:test';
import assert from 'node:assert/strict';
import { findMarks, marksFor } from '../src/lilypond/system-marks.js';

const vars = new Map([
  ['PartPOneVoiceOne', 'PartPOneVoiceOne = {\n    \\mbbbSongFirst "Carol" \\tempo "Andante" 4=72 c\'\'4 d\'\'2. | % 2\n    \\mark \\default e\'\'1 | % 3\n    \\mbbbSong "Next" \\tempo "Presto" 2=120 f\'\'1 }'],
  ['PartPTwoVoiceOne', 'PartPTwoVoiceOne = {\n    c\'1 | % 2\n    d\'1 | % 3\n    e\'1 }'],
  ['PartPThreeVoiceOne', 'PartPThreeVoiceOne = {\n    c1 | % 2\n    d1 | % 3\n    \\tempo "Presto" 2=120 e1 }'],
  ['PartPThreeLyricsOne', 'PartPThreeLyricsOne = \\lyricmode { \\tempo "x" la }'],
]);

test('findMarks finds tempo and rehearsal marks with their bars', () => {
  const marks = findMarks(vars.get('PartPOneVoiceOne'));
  assert.deepEqual(marks.map((m) => m.key), ['0|\\tempo "Andante" 4=72', '2|\\mark \\default', '3|\\tempo "Presto" 2=120']);
});

test('marksFor gives a part the marks written on other staves, once each', () => {
  const { defs, voices } = marksFor(vars, '\\new Staff << \\context Voice = "a" { \\PartPTwoVoiceOne } >>');
  assert.deepEqual(voices, ['\\new Devnull \\mbbbMarksOnly \\MarksPartPOneVoiceOne']);
  assert.match(defs[0], /^MarksPartPOneVoiceOne = \{/);
  assert.match(defs[0], /\\tempo "Andante" 4=72/);
  assert.match(defs[0], /\\mbbbSongQuiet/);
  assert.doesNotMatch(defs[0], /mbbbSongFirst|mbbbSong "/);
});

test('marksFor leaves out marks the part already has', () => {
  // The third part has the Presto itself, so the copy keeps only the Andante and the mark.
  const { defs } = marksFor(vars, '\\new Staff { \\PartPThreeVoiceOne }');
  assert.equal(defs.length, 1);
  assert.doesNotMatch(defs[0], /Presto/);
  assert.match(defs[0], /Andante/);
  // The part that wrote them needs no copies.
  assert.deepEqual(marksFor(vars, '\\new Staff { \\PartPOneVoiceOne }').voices, []);
});
