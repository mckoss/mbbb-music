import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setMidiSound, MIDI_SOUND } from '../src/lilypond/generate.js';
import { wavPeak, lameArgs, fluidsynthArgs, pickSoundfont, SYNTH_COMMANDS } from '../src/lilypond/pipeline.js';

const STAFF = String.raw`\new Staff
        <<
            \set Staff.instrumentName = "Trumpet in B♭"
            \context Staff << \context Voice = "PartPOneVoiceOne" {  \PartPOneVoiceOne } >>
            >>`;

test('setMidiSound gives a pitched staff its instrument and stereo position', () => {
  const t = setMidiSound(STAFF, 'Trumpet in B♭ 1');
  assert.match(t, /^\\new Staff\s*<<\n\s*\\set Staff\.midiInstrument = "trumpet" \\set Staff\.midiPanPosition = #-0\.1/);
  // Only once, and idempotent.
  assert.equal(setMidiSound(t, 'Trumpet 1'), t);
});

test('setMidiSound maps instruments General MIDI lacks', () => {
  assert.match(setMidiSound(STAFF, 'Euphonium'), /midiInstrument = "trombone"/);
  assert.match(setMidiSound(STAFF, 'Alto Horn in E♭'), /midiInstrument = "french horn"/);
  assert.match(setMidiSound(STAFF, 'Mellophone'), /midiInstrument = "french horn"/);
  assert.match(setMidiSound(STAFF, 'Baritone Saxophone'), /midiInstrument = "baritone sax"/);
  assert.match(setMidiSound(STAFF, 'Sousaphone'), /midiInstrument = "tuba"/);
});

test('setMidiSound replaces an existing sound and leaves unknown instruments alone', () => {
  const set = String.raw`\new Staff << \set Staff.midiInstrument = "acoustic grand" \set Staff.instrumentName = "Tuba" >>`;
  const t = setMidiSound(set, 'Tuba');
  assert.equal(t.match(/midiInstrument/g).length, 1);
  assert.match(t, /"tuba"/);
  assert.equal(setMidiSound(STAFF, 'Kazoo'), STAFF);
});

test('setMidiSound keeps a \\with block', () => {
  const w = String.raw`\new Staff \with { \consists "Ambitus_engraver" } << \PartPOneVoiceOne >>`;
  assert.match(setMidiSound(w, 'Flute'), /\\with \{ \\consists "Ambitus_engraver" \} <<\n\s*\\set Staff\.midiInstrument = "flute"/);
});

test('every band instrument has a sound with a pan inside -1..1', () => {
  for (const [slug, [name, pan]] of Object.entries(MIDI_SOUND)) {
    assert.ok(name && pan >= -1 && pan <= 1, slug);
  }
});

function wav16(samples) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(s, i * 2));
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(1, 2); fmt.writeUInt32LE(44100, 4);
  fmt.writeUInt32LE(88200, 8); fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
  const chunk = (id, body) => { const h = Buffer.alloc(8); h.write(id, 0, 'ascii'); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body]); };
  const body = Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', fmt), chunk('data', data)]);
  const riff = Buffer.alloc(8); riff.write('RIFF', 0, 'ascii'); riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

test('wavPeak reads the loudest 16-bit sample; lameArgs scales it to -1 dBFS', () => {
  const peak = wavPeak(wav16([0, 1000, -16384, 200]));
  assert.equal(peak, 0.5);
  const args = lameArgs(peak, 'in.wav', 'out.mp3');
  assert.deepEqual(args.slice(args.indexOf('--scale'), args.indexOf('--scale') + 2), ['--scale', '1.782']);
  assert.ok(args.includes('-V') && args[args.indexOf('-V') + 1] === '0');
  // Not a WAV, or silence: leave the level alone.
  assert.equal(wavPeak(Buffer.from('not a wav file')), 0);
  assert.ok(lameArgs(0, 'a', 'b').includes('1.000'));
});

test('fluidsynth renders without chorus, with reverb, soundfont then MIDI last', () => {
  const a = fluidsynthArgs('sf.sf3', 'band.midi', 'band.wav');
  assert.deepEqual(a.slice(-2), ['sf.sf3', 'band.midi']);
  assert.equal(a[a.indexOf('-C') + 1], '0');
  assert.equal(a[a.indexOf('-F') + 1], 'band.wav');
  assert.ok(!a.includes('-f'), 'no command file unless one is given');
  const b = fluidsynthArgs('sf.sf3', 'band.midi', 'band.wav', 'synth.cfg');
  assert.equal(b[b.indexOf('-f') + 1], 'synth.cfg');
  assert.match(SYNTH_COMMANDS, /^interp 7\n$/);
});

test('pickSoundfont uses the configured sound set when it exists, else falls back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-'));
  const mine = join(dir, 'mine.sf2');
  writeFileSync(mine, 'x');
  assert.equal(await pickSoundfont(mine), mine);
  const picked = await pickSoundfont(join(dir, 'missing.sf2'));
  assert.ok(typeof picked === 'string' && picked.length > 0);
});
