import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildCache, noCache, stepKey, hashOf } from '../src/lilypond/build-cache.js';
import { renderMusicXml, refreshAudioFromLy, midiTrackCount } from '../src/lilypond/pipeline.js';
import { midiFromScoreLy, staffLabel } from '../src/lilypond/generate.js';
import { midiChunks, midiSubset, mixWavs, dbToGain, renderPracticeMix } from '../src/lilypond/mix.js';
import { parseMidi } from '../src/lilypond/midi.js';
import { matchTrack, mixLabel } from '../src/lib/practice-mix.ts';
import { buildProgress } from '../src/lib/build-progress.ts';

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const has = (bin, args = ['--version']) => {
  try {
    execFileSync(bin, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const hasLilypond = has('lilypond') && has('musicxml2ly');
const hasAudio = hasLilypond && has('fluidsynth', ['--version']) && has('lame', ['--version']);

test('buildCache keeps files by key in a content store and checks the blob is there', async () => {
  const dir = tmp('mbbb-cache-');
  const cache = buildCache({ indexPath: join(dir, 'cache.json'), casDir: join(dir, 'cas') });
  const f = join(dir, 'a.txt');
  writeFileSync(f, 'hello');
  assert.equal(await cache.get('engrave:x'), null);
  const { sha256 } = await cache.put('engrave:x', f);
  const hit = await cache.get('engrave:x');
  assert.equal(hit.sha256, sha256);
  assert.equal(readFileSync(hit.path, 'utf8'), 'hello');
  assert.ok(cache.holds(sha256, 'engrave:'));
  assert.ok(!cache.holds(sha256, 'mix:'));
  // A fresh instance reads the index back.
  const again = buildCache({ indexPath: join(dir, 'cache.json'), casDir: join(dir, 'cas') });
  assert.equal((await again.get('engrave:x')).sha256, sha256);
  // A blob gone from the store is a miss, never a broken path.
  unlinkSync(hit.path);
  assert.equal(await again.get('engrave:x'), null);
  assert.equal(await noCache.get('engrave:x'), null);
});

test('stepKey changes with any input and names its step', () => {
  const a = stepKey('engrave', '2.24.3', 'source', { part: 'Trumpet' });
  assert.match(a, /^engrave:[0-9a-f]{64}$/);
  assert.equal(a, stepKey('engrave', '2.24.3', 'source', { part: 'Trumpet' }));
  assert.notEqual(a, stepKey('engrave', '2.24.3', 'source!', { part: 'Trumpet' }));
  assert.notEqual(a, stepKey('engrave', '2.24.4', 'source', { part: 'Trumpet' }));
  assert.notEqual(a, stepKey('midi', '2.24.3', 'source', { part: 'Trumpet' }));
  assert.notEqual(hashOf('ab', 'c'), hashOf('a', 'bc'));
});

const eighths = (notes, o) => notes.map((st) => `<note><pitch><step>${st}</step><octave>${o}</octave></pitch><duration>1</duration><type>quarter</type></note>`).join('');
const SONG = (tuba = ['C', 'G', 'C', 'G']) => `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><part-list>
<score-part id="P1"><part-name>Trumpet in B♭</part-name></score-part><score-part id="P2"><part-name>Tuba</part-name></score-part></part-list>
<part id="P1"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><direction><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>120</per-minute></metronome></direction-type><sound tempo="120"/></direction>${eighths(['C', 'D', 'E', 'F'], 5)}</measure></part>
<part id="P2"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>F</sign><line>4</line></clef></attributes>${eighths(tuba, 2)}</measure></part>
</score-partwise>`;

test('a rebuild reuses every unchanged step and redoes only what a change touches', { skip: !hasLilypond && 'LilyPond not installed', timeout: 240_000 }, async () => {
  const dir = tmp('mbbb-incr-');
  const cache = buildCache({ indexPath: join(dir, 'cache.json'), casDir: join(dir, 'cas') });
  const build = async (n, xml, extra = {}) => {
    const xmlPath = join(dir, `s${n}.musicxml`);
    writeFileSync(xmlPath, xml);
    const lines = [];
    const r = await renderMusicXml({ xmlPath, songSlug: 'song', title: 'Song', workDir: join(dir, `w${n}`), formats: ['letter'], saxTrumpet: false, audio: hasAudio, cache, log: (m) => lines.push(m), ...extra });
    return { ...r, lines };
  };
  const first = await build(1, SONG());
  assert.equal(first.report.reused.length, 0);
  assert.ok(first.outputs.every((o) => !o.reused));
  assert.deepEqual(first.midi.tracks, ['Trumpet in B♭', 'Tuba']);

  // Same input: nothing is made again.
  const second = await build(2, SONG());
  const pdfs = second.outputs.filter((o) => o.name.endsWith('.pdf'));
  assert.ok(pdfs.length >= 3 && pdfs.every((o) => o.reused), 'every PDF reused');
  assert.ok(second.report.reused.some((r) => /^Engraving: 3 of 3 PDFs reused/.test(r)));
  assert.ok(second.report.reused.some((r) => /^MIDI: reused/.test(r)));
  if (hasAudio) assert.ok(second.outputs.find((o) => o.kind === 'audio').reused);
  assert.ok(second.lines.some((l) => /^Engraving 0 PDFs \(3 unchanged, reused\)$/.test(l)));

  // The tuba changes: its part and the full score are engraved again, the
  // trumpet part is reused, and the MIDI and MP3 are made again.
  const third = await build(3, SONG(['F', 'G', 'A', 'B']));
  const byName = Object.fromEntries(third.outputs.map((o) => [o.name, o]));
  assert.ok(Object.entries(byName).find(([k]) => /trumpet.*letter/.test(k))[1].reused, 'trumpet reused');
  assert.ok(!Object.entries(byName).find(([k]) => /tuba.*letter/.test(k))[1].reused, 'tuba made again');
  assert.ok(!byName['song-score-letter.pdf'].reused, 'score made again');
  assert.ok(!third.report.reused.some((r) => /^MIDI/.test(r)));

  // force: everything runs again.
  const fourth = await build(4, SONG(['F', 'G', 'A', 'B']), { force: true });
  assert.equal(fourth.report.reused.length, 0);
  assert.ok(fourth.outputs.every((o) => !o.reused));
});

test('staffLabel reads plain and flat-sign instrument names', () => {
  assert.equal(staffLabel('\\set Staff.instrumentName = "Tuba"'), 'Tuba');
  assert.equal(staffLabel('\\set Staff.instrumentName = \\markup { "Trumpet in B" \\smaller \\flat " 1" }'), 'Trumpet in Bb 1');
  assert.equal(staffLabel('\\set Staff.instrumentName = \\markup { \\concat { "Trumpet in B" \\smaller \\flat } }\n\\context Voice { \\PartPOneVoiceOne }'), 'Trumpet in Bb');
  assert.equal(staffLabel('\\new Staff << >>'), '');
});

test('midiFromScoreLy turns a stored full-score master into a played MIDI score', () => {
  const ly = String.raw`\version "2.24.3"
\include "articulate.ly"
#(set-global-staff-size 16)
mbbbCue = #(define-music-function (m) (ly:music?) #{ \once \set fontSize = #-4 #m #})

\header {
  title = "T"
  tagline = ##f
}

PartPOneVoiceOne =  \relative c'' { c4 d e f }

PartPTwoVoiceOne =  \relative c { c4 g c g }

\score {
  <<
    \new Staff
    <<
      \set Staff.instrumentName = \markup { "Trumpet in B" \smaller \flat }
      \context Staff << \context Voice = "PartPOneVoiceOne" { \PartPOneVoiceOne } >>
    >>
    \new Staff
    <<
      \set Staff.instrumentName = "Euphonium"
      \context Staff << \context Voice = "PartPTwoVoiceOne" { \PartPTwoVoiceOne } >>
    >>
  >>
  \layout { }
}`;
  const r = midiFromScoreLy(ly, { tempo: 132, swing: { first: 2, second: 1, unit: 8 } });
  assert.deepEqual(r.tracks, ['Trumpet in Bb', 'Euphonium']);
  assert.equal(r.hasTempo, false);
  assert.match(r.source, /midiInstrument = "trumpet"/);
  assert.match(r.source, /midiInstrument = "trombone"/);
  assert.match(r.source, /\\tempo 4 = 132/);
  assert.match(r.source, /\\applySwing 8/);
  assert.match(r.source, /skip-of-length/, 'cue notes silent');
  assert.doesNotMatch(r.source, /fontSize = #-4/, 'the layout cue definition is dropped');
  assert.doesNotMatch(r.source, /\\layout/);
});

test('refreshAudioFromLy renders a stored master to real-instrument MIDI', { skip: !hasLilypond && 'LilyPond not installed', timeout: 120_000 }, async () => {
  const dir = tmp('mbbb-legacy-');
  const xmlPath = join(dir, 's.musicxml');
  writeFileSync(xmlPath, SONG());
  const built = await renderMusicXml({ xmlPath, songSlug: 'song', title: 'Song', workDir: join(dir, 'w'), formats: ['letter'], parts: false, saxTrumpet: false, audio: false });
  const ly = built.outputs.find((o) => o.name === 'song.ly').path;
  const r = await refreshAudioFromLy({ scoreLyPath: ly, songSlug: 'song', workDir: join(dir, 'a'), tempo: 100 });
  assert.deepEqual(r.midi.tracks, ['Trumpet in Bb', 'Tuba']);
  const bytes = readFileSync(r.midi.path);
  const programs = new Set();
  for (let i = 0; i < bytes.length - 1; i++) if ((bytes[i] & 0xf0) === 0xc0 && bytes[i + 1] < 128) programs.add(bytes[i + 1]);
  assert.deepEqual([...programs].sort((a, b) => a - b), [56, 58]);
  assert.equal(midiTrackCount(bytes), 3);
});

test('readingsOnly engraves just the transposition a player asked for', { skip: !hasLilypond && 'LilyPond not installed', timeout: 120_000 }, async () => {
  const dir = tmp('mbbb-readas-');
  const xmlPath = join(dir, 's.musicxml');
  writeFileSync(xmlPath, SONG());
  const lines = [];
  const r = await renderMusicXml({
    xmlPath, songSlug: 'song', title: 'Song', workDir: join(dir, 'w'), readingsOnly: true,
    readAs: [{ from: 'trumpet', partNumber: null, to: 'trombone' }], log: (m) => lines.push(m),
  });
  assert.deepEqual(r.outputs.map((o) => o.name), ['song-trumpet-bflat-for-trombone-bflat-letter.pdf', 'song-trumpet-bflat-for-trombone-bflat-lyre.pdf']);
  assert.ok(r.outputs.every((o) => o.kind === 'part' && o.transposition.to === 'trombone' && o.transposition.from === 'trumpet'));
  assert.equal(r.midi, null);
  assert.deepEqual(r.report.warnings, []);
  assert.ok(readFileSync(r.outputs[0].path).subarray(0, 4).toString() === '%PDF');
  // An ordinary build engraves none unless asked.
  const plain = await renderMusicXml({ xmlPath, songSlug: 'song', title: 'Song', workDir: join(dir, 'p'), formats: ['letter'], audio: false });
  assert.ok(plain.outputs.every((o) => !o.transposition));
});

// A tiny two-track MIDI: tempo track, then two note tracks.
function tinyMidi() {
  const trk = (body) => Buffer.concat([Buffer.from('MTrk'), Buffer.from([0, 0, 0, body.length]), Buffer.from(body)]);
  const header = Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 3, 0, 96]);
  const end = [0x00, 0xff, 0x2f, 0x00];
  return Buffer.concat([
    header,
    trk([0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, ...end]),
    trk([0x00, 0x90, 60, 100, 0x60, 0x80, 60, 0, ...end]),
    trk([0x00, 0x91, 48, 100, 0x60, 0x81, 48, 0, ...end]),
  ]);
}

test('midiSubset keeps the tempo track and the chosen tracks', () => {
  const midi = tinyMidi();
  assert.equal(midiChunks(midi).tracks.length, 3);
  const minus = midiSubset(midi, (i) => i !== 1);
  assert.equal(minus.readUInt16BE(10), 2);
  assert.deepEqual(parseMidi(minus).tracks.flatMap((t) => t.notes.map((n) => n.note)), [48]);
  const only = midiSubset(midi, (i) => i === 1);
  assert.deepEqual(parseMidi(only).tracks.flatMap((t) => t.notes.map((n) => n.note)), [60]);
});

function wav16(samples) {
  const out = Buffer.alloc(44 + samples.length * 2);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + samples.length * 2, 4);
  out.write('WAVEfmt ', 8, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(44100, 24);
  out.writeUInt32LE(88200, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => out.writeInt16LE(s, 44 + 2 * i));
  return out;
}
const samplesOf = (wav) => Array.from({ length: (wav.length - 44) / 2 }, (_, i) => wav.readInt16LE(44 + 2 * i));

test('mixWavs sums at the given gains, pads the shorter input and peaks at -1 dBFS', () => {
  const band = wav16([10000, 10000, 10000]);
  const part = wav16([10000]);
  const out = samplesOf(mixWavs([{ wav: band, gain: dbToGain(-10) }, { wav: part, gain: 1 }]));
  assert.equal(out.length, 3);
  assert.equal(out[0], Math.round(0.891 * 32767), 'loudest sample at -1 dBFS');
  // The part is ~3.16× the band in the first sample; the band alone after it.
  assert.ok(Math.abs(out[1] / out[0] - dbToGain(-10) / (1 + dbToGain(-10))) < 0.001);
});

test('a practice mix renders boosted and minus MP3s', { skip: !hasAudio && 'fluidsynth/lame not installed', timeout: 120_000 }, async () => {
  const dir = tmp('mbbb-mix-');
  for (const mode of ['boost', 'minus']) {
    const mp3 = await renderPracticeMix({ midi: tinyMidi(), track: 1, mode, workDir: join(dir, mode) });
    assert.ok(existsSync(mp3) && readFileSync(mp3).length > 1000, mode);
  }
  await assert.rejects(renderPracticeMix({ midi: tinyMidi(), track: 3, mode: 'boost', workDir: join(dir, 'x') }), /No track 3/);
});

test('matchTrack finds a part’s track by instrument and number', () => {
  const tracks = [
    { track: 1, name: 'Trumpet in B♭ 1', instrumentSlug: 'trumpet', partNumber: 1 },
    { track: 2, name: 'Trumpet in B♭ 2', instrumentSlug: 'trumpet', partNumber: 2 },
    { track: 3, name: 'Trombone', instrumentSlug: 'trombone', partNumber: null },
    { track: 4, name: 'Drum Set', instrumentSlug: 'drums', partNumber: null },
  ];
  assert.equal(matchTrack(tracks, { instrumentSlug: 'trumpet', partNumber: 2 })?.track, 2);
  assert.equal(matchTrack(tracks, { instrumentSlug: 'trumpet', partNumber: null })?.track, 1);
  assert.equal(matchTrack(tracks, { instrumentSlug: 'trumpet', partNumber: 3 }), null, 'never guesses among several');
  assert.equal(matchTrack(tracks, { instrumentSlug: 'trombone', partNumber: 2 })?.track, 3, 'a single track takes any number');
  assert.equal(matchTrack(tracks, { instrumentSlug: 'alto-horn', partNumber: 1 })?.track, 3, 'alto horn hears the trombone line it was made from');
  assert.equal(matchTrack(tracks, { instrumentSlug: 'drums', partNumber: null })?.track, 4);
  assert.equal(matchTrack(tracks, { instrumentSlug: 'flute', partNumber: null }), null);
  assert.equal(mixLabel('Trumpet in B♭ 2', 'boost'), 'Trumpet in B♭ 2 boosted — LilyPond synth');
  assert.equal(mixLabel('Trumpet in B♭ 2', 'minus'), 'Band minus Trumpet in B♭ 2 — LilyPond synth');
});

test('progress reads a part whose notes were reused', () => {
  const p = buildProgress([{ msg: 'Part 2 of 4 — Trumpet: PDF unchanged, reusing its notes' }], { pdf: true });
  assert.equal(p.stage, 'Part 2 of 4 — Trumpet · unchanged, notes reused');
});

test('a draft rebuild reuses the notes read from unchanged part PDFs', { skip: !hasLilypond && 'LilyPond not installed', timeout: 240_000 }, async () => {
  const { buildFromPdfs } = await import('../src/omr/pipeline.js');
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const dir = tmp('mbbb-omr-incr-');
  // Stand-ins for Audiveris (writes an .mxl that is plain MusicXML, counting
  // its runs) and unzip (lists and prints it).
  const xmlFor = (o) => `<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>x</part-name></score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>${eighths(['C', 'D', 'E', 'F'], o)}</measure></part></score-partwise>`;
  writeFileSync(join(dir, 'score.xml'), xmlFor(5));
  const runs = join(dir, 'runs.log');
  const audiveris = join(dir, 'audiveris.sh');
  writeFileSync(audiveris, `#!/bin/sh\nout="$4"\necho run >> '${runs}'\ncp '${join(dir, 'score.xml')}' "$out/part.mxl"\n`, { mode: 0o755 });
  const unzip = join(dir, 'unzip.sh');
  writeFileSync(unzip, `#!/bin/sh\nif [ "$1" = "-Z1" ]; then echo score.xml; else cat "$2"; fi\n`, { mode: 0o755 });
  const pdf = async (name, text) => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.drawText(text, { x: 40, y: 700, size: 12, font: await doc.embedFont(StandardFonts.Helvetica) });
    const path = join(dir, name);
    writeFileSync(path, await doc.save());
    return path;
  };
  const parts = [
    { pdfPath: await pdf('t.pdf', 'Swing'), name: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat' },
    { pdfPath: await pdf('a.pdf', 'Alto'), name: 'Alto Sax', instrumentSlug: 'alto-sax', key: 'eflat' },
  ];
  const cache = buildCache({ indexPath: join(dir, 'cache.json'), casDir: join(dir, 'cas') });
  const env = { ...process.env, AUDIVERIS_BIN: audiveris, UNZIP_BIN: unzip, COPYIST_BIN: join(dir, 'no-copyist') };
  const build = (n, extra = {}) =>
    buildFromPdfs({ parts, songSlug: 'song', title: 'Song', tempo: 120, workDir: join(dir, `w${n}`), cache, env, ...extra });
  const runCount = () => (existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n').length : 0);

  const first = await build(1);
  assert.equal(runCount(), 2);
  assert.ok(!first.report.reused.some((r) => /^Reading notes/.test(r)));
  assert.ok(first.report.omr[0].notes.some((n) => /Style marking "Swing"/.test(n)), 'swing read from the text layer');

  const second = await build(2);
  assert.equal(runCount(), 2, 'OMR did not run again');
  assert.ok(second.report.reused.some((r) => /^Reading notes: 2 of 2 part PDFs reused/.test(r)));
  assert.ok(second.report.omr[0].notes.some((n) => /Style marking "Swing"/.test(n)), 'markings still read on reuse');
  assert.ok(second.outputs.filter((o) => o.name.endsWith('.pdf')).every((o) => o.reused));

  // A changed PDF is read again; the other is reused.
  parts[1].pdfPath = await pdf('a2.pdf', 'Alto (new)');
  const third = await build(3);
  assert.equal(runCount(), 3);
  assert.ok(third.report.reused.some((r) => /^Reading notes: 1 of 2/.test(r)));

  await build(4, { force: true });
  assert.equal(runCount(), 5, 'force reads every PDF');
});

test('stopping a draft build kills the running OMR tool', { timeout: 60_000 }, async () => {
  const { buildFromPdfs } = await import('../src/omr/pipeline.js');
  const { withAbort, BuildStopped } = await import('../src/lilypond/abort.js');
  const { PDFDocument } = await import('pdf-lib');
  const dir = tmp('mbbb-omr-stop-');
  // A stand-in Audiveris that would run for a minute.
  const audiveris = join(dir, 'audiveris.sh');
  writeFileSync(audiveris, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const pdfPath = join(dir, 'p.pdf');
  writeFileSync(pdfPath, await doc.save());
  const parts = [
    { pdfPath, name: 'Trumpet', instrumentSlug: 'trumpet', key: 'bflat' },
    { pdfPath, name: 'Tuba', instrumentSlug: 'tuba', key: 'bflat' },
  ];
  const ctrl = new AbortController();
  const lines = [];
  const started = Date.now();
  setTimeout(() => ctrl.abort(), 500);
  await assert.rejects(
    withAbort(ctrl.signal, () =>
      buildFromPdfs({ parts, songSlug: 's', title: 'S', workDir: join(dir, 'w'), env: { ...process.env, AUDIVERIS_BIN: audiveris, COPYIST_BIN: join(dir, 'no-copyist') }, log: (l) => lines.push(l) }),
    ),
    BuildStopped,
  );
  assert.ok(Date.now() - started < 10_000, 'stopped without waiting for the tool');
  assert.ok(!lines.some((l) => /Part 2 of 2/.test(l)), 'the next part never started');
});
