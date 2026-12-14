import test from 'node:test';
import assert from 'node:assert/strict';

import { SHAPE, beatClass, parseSmf, seeded, shapeMidi, shapeSettings, timeSignatures, writeSmf } from '../src/lilypond/shape.js';
import { parseMidi } from '../src/lilypond/midi.js';
import { midiChunks } from '../src/lilypond/mix.js';

const DIV = 384;
const meta = (tick, type, ...data) => ({ tick, kind: 'meta', bytes: Uint8Array.from([0xff, type, ...data]) });
const on = (tick, ch, key, vel) => ({ tick, kind: 'chan', bytes: Uint8Array.from([0x90 | ch, key, vel]) });
const off = (tick, ch, key) => ({ tick, kind: 'chan', bytes: Uint8Array.from([0x90 | ch, key, 0]) });
const note = (tick, len, ch, key, vel) => [on(tick, ch, key, vel), off(tick + len, ch, key)];
const tempoTrack = (num = 4, den = 2) => [meta(0, 0x58, num, den, 24, 8), meta(0, 0x51, 0x07, 0xa1, 0x20), meta(0, 0x2f)];
const end = (tick) => meta(tick, 0x2f);

/** Notes of one track of a shaped file, in order: { tick, end, key, vel }. */
function notesOf(buf, track) {
  const events = parseSmf(buf).tracks[track];
  const open = new Map();
  const out = [];
  for (const e of events) {
    if (e.kind !== 'chan') continue;
    const kind = e.bytes[0] & 0xf0;
    if (kind === 0x90 && e.bytes[2] > 0) {
      const n = { tick: e.tick, end: null, key: e.bytes[1], vel: e.bytes[2] };
      out.push(n);
      open.set(e.bytes[1], [...(open.get(e.bytes[1]) ?? []), n]);
    } else if (kind === 0x90 || kind === 0x80) {
      const n = open.get(e.bytes[1])?.shift();
      if (n) n.end = e.tick;
    }
  }
  return out;
}

const ccOf = (buf, track, controller) =>
  parseSmf(buf).tracks[track].filter((e) => e.kind === 'chan' && (e.bytes[0] & 0xf0) === 0xb0 && e.bytes[1] === controller).map((e) => ({ tick: e.tick, value: e.bytes[2] }));

test('writeSmf ∘ parseSmf round-trips every event with its tick', () => {
  const tracks = [tempoTrack(), [meta(0, 0x03, 65, 66), { tick: 0, kind: 'chan', bytes: Uint8Array.from([0xc0, 56]) }, ...note(0, DIV, 0, 60, 86), ...note(DIV, DIV / 2, 0, 62, 95), { tick: 3 * DIV, kind: 'sysex', bytes: Uint8Array.from([0xf0, 1, 2, 0xf7]) }, end(4 * DIV)]];
  const buf = writeSmf({ format: 1, division: DIV, tracks });
  const back = parseSmf(buf);
  assert.equal(back.division, DIV);
  assert.deepEqual(
    back.tracks.map((t) => t.map((e) => [e.tick, e.kind, [...e.bytes]])),
    tracks.map((t) => t.map((e) => [e.tick, e.kind, [...e.bytes]])),
  );
  assert.equal(parseMidi(buf).tracks[0].notes.length, 2);
  assert.equal(midiChunks(buf).tracks.length, 2);
});

test('timeSignatures and beatClass know compound meters and a default 4/4', () => {
  const four = timeSignatures([tempoTrack()], DIV);
  assert.equal(four[0].barTicks, 4 * DIV);
  assert.equal(beatClass(0, four), 'down');
  assert.equal(beatClass(DIV, four), 'beat');
  assert.equal(beatClass(2 * DIV, four), 'strong');
  assert.equal(beatClass(2 * DIV + DIV / 2, four), 'off');
  assert.equal(beatClass(4 * DIV + 1, four), 'down');
  const six = timeSignatures([tempoTrack(6, 3)], DIV);
  assert.equal(six[0].beatTicks, (3 * DIV) / 2);
  assert.equal(six[0].beats, 2);
  assert.equal(beatClass((3 * DIV) / 2, six), 'beat');
  assert.equal(beatClass(DIV / 2, six), 'off');
  assert.equal(timeSignatures([[end(0)]], DIV)[0].num, 4);
});

test('shapeMidi widens dynamics and accents the downbeat over the off-beats', () => {
  // A bar of mf eighths and a bar of p eighths, then rest (no phrase arch over 2 notes... use 8).
  const eighths = (start, vel) => Array.from({ length: 8 }, (_, i) => note(start + (i * DIV) / 2, DIV / 2 - 20, 0, 60 + i, vel)).flat();
  const buf = writeSmf({ format: 1, division: DIV, tracks: [tempoTrack(), [...eighths(0, 86), ...eighths(8 * DIV, 69), end(16 * DIV)]] });
  const shaped = notesOf(shapeMidi(buf), 1);
  const mf = shaped.slice(0, 8);
  const p = shaped.slice(8);
  const mean = (xs) => xs.reduce((a, n) => a + n.vel, 0) / xs.length;
  assert.ok(mean(mf) > 84 && mean(mf) < 90, `mf stays near 86: ${mean(mf)}`);
  assert.ok(mean(p) > 55 && mean(p) < 68, `p drops below LilyPond's 69: ${mean(p)}`);
  assert.ok(mf[0].vel > mf[1].vel, 'downbeat louder than the following off-beat');
  assert.ok(mf[0].vel > mf[3].vel);
  for (const n of shaped) assert.ok(n.vel >= 1 && n.vel <= 127);
});

test('shapeMidi humanises pitched onsets a little, keeps drums exact and chords together', () => {
  const pitched = Array.from({ length: 16 }, (_, i) => [...note((i * DIV) / 2, DIV / 2 - 20, 0, 60, 86), ...note((i * DIV) / 2, DIV / 2 - 20, 0, 64, 86)]).flat();
  const drums = Array.from({ length: 16 }, (_, i) => note((i * DIV) / 2, DIV / 4, 9, 38, 86)).flat();
  const buf = writeSmf({ format: 1, division: DIV, tracks: [tempoTrack(), [...pitched, end(8 * DIV)], [...drums, end(8 * DIV)]] });
  const out = shapeMidi(buf);
  const p = notesOf(out, 1);
  const d = notesOf(out, 2);
  let moved = 0;
  for (let i = 0; i < 16; i++) {
    const a = p[2 * i];
    const b = p[2 * i + 1];
    assert.equal(a.tick, b.tick, 'a chord moves as one');
    const dev = Math.abs(a.tick - (i * DIV) / 2);
    assert.ok(dev <= SHAPE.jitterBeats * DIV + 1, `nudge within ±1/64 beat: ${dev}`);
    if (dev > 0) moved++;
    assert.equal(a.end - a.tick, DIV / 2 - 20, 'duration kept');
  }
  assert.ok(moved > 4, 'most onsets are nudged');
  d.forEach((n, i) => assert.equal(n.tick, (i * DIV) / 2, 'drums stay on the grid'));
  // Deterministic: the same input shapes the same way.
  assert.deepEqual([...shapeMidi(buf)], [...out]);
});

test('shapeMidi swells a long note alone on its channel with CC 11 and resets it', () => {
  const tracks = [tempoTrack(), [...note(0, 4 * DIV, 0, 60, 95), ...note(4 * DIV, DIV / 2, 0, 62, 95), end(5 * DIV)], [...note(0, 4 * DIV, 1, 55, 95), ...note(DIV, DIV, 1, 59, 95), end(5 * DIV)]];
  const out = shapeMidi(writeSmf({ format: 1, division: DIV, tracks }));
  const swell = ccOf(out, 1, 11);
  assert.ok(swell.length > 6, 'a curve of expression steps');
  assert.equal(swell[0].tick, 0);
  assert.equal(swell[0].value, 127, 'expression starts full');
  const values = swell.slice(1).map((c) => c.value);
  assert.equal(values[0], SHAPE.swell.start);
  assert.equal(Math.max(...values), 127, 'peaks at full');
  const last = swell[swell.length - 1];
  assert.equal(last.value, 127, 'reset for the next note');
  assert.ok(last.tick >= 4 * DIV - SHAPE.jitterBeats * DIV - 1);
  assert.ok(values[values.length - 2] < 127, 'tapers before the release');
  // A long note with another note sounding on its channel is left alone.
  const other = ccOf(out, 2, 11);
  assert.deepEqual(other, [{ tick: 0, value: 127 }]);
});

test('shapeMidi arches a phrase and never lets a nudged note overlap the next of its pitch', () => {
  const melody = Array.from({ length: 12 }, (_, i) => note(i * DIV, DIV, 0, 60, 86)).flat();
  const out = shapeMidi(writeSmf({ format: 1, division: DIV, tracks: [tempoTrack(), [...melody, end(13 * DIV)]] }), { ...SHAPE, jitterBeats: 1 / 16, velJitter: 0, downbeat: 1, strong: 1, offbeat: 1 });
  const notes = notesOf(out, 1);
  for (let i = 1; i < notes.length; i++) assert.ok(notes[i - 1].end <= notes[i].tick, `note ${i - 1} ends before note ${i} begins`);
  const mid = notes[6].vel;
  assert.ok(mid > notes[0].vel && mid > notes[11].vel, `phrase middle (${mid}) above its ends (${notes[0].vel}, ${notes[11].vel})`);
});

test('seeded generators repeat and shapeSettings names the parameters', () => {
  const a = seeded(1);
  const b = seeded(1);
  assert.equal(a(), b());
  assert.notEqual(seeded(2)(), seeded(3)());
  assert.match(shapeSettings(), /"expand":1\.4/);
});
