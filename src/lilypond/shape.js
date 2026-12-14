// Expression shaping of the band MIDI before it is played.
//
// LilyPond's MIDI is exact: every note of an `mf` passage has the same
// velocity, every onset sits on the grid, and no controller but pan is ever
// written, so the sampled instruments play flat. This pass rewrites the MIDI
// the way a careful sequencer would, deterministically (the same MIDI always
// shapes the same way; the "random" parts come from a seeded generator):
//
//   1. Dynamics are widened: LilyPond spaces p..ff over a narrow 69..101, so
//      the difference between soft and loud is stretched around mf.
//   2. Metric accents: the downbeat of each bar is a little louder, the other
//      strong beat (3 in 4/4, the second dotted quarter in 6/8) a touch, and
//      notes off the beat a little softer. Drums get these too.
//   3. Phrases: a run of notes between rests of a beat or more swells gently
//      to its middle and eases off toward its end.
//   4. Long notes (1.5 beats or more, alone on their channel) bloom: MIDI
//      expression (CC 11) rises through the note and tapers before the release.
//   5. Humanising: each onset is nudged by up to ±1/64 of a beat (about 8 ms at
//      120 bpm; half that on a downbeat; a chord moves as one), velocities by
//      ±2. Drums keep their exact timing.
//
// Everything else — tempo, time signatures, programs, pan, track layout — is
// copied through unchanged, so practice mixes (which drop whole tracks) and the
// fidelity check (which uses the unshaped MIDI) are unaffected.

/** The shaping parameters; `shapeSettings()` puts them in the audio cache key. */
export const SHAPE = {
  /** Velocity expansion around LilyPond's mf (86): 1.4 puts p near 62 and ff near 107. */
  expand: 1.4,
  center: 86,
  /** Metric accent multipliers. */
  downbeat: 1.06,
  strong: 1.03,
  offbeat: 0.96,
  /** Phrase arch: how much louder (fraction) the middle of a phrase is than its ends. */
  arch: 0.04,
  /** A rest this long (in beats) ends a phrase. */
  phraseRest: 1,
  /** Long-note swell: shortest note (beats) and the CC 11 curve start / peak / release. */
  swellMinBeats: 1.5,
  swell: { start: 116, peak: 127, end: 110, peakAt: 0.6, endAt: 0.95 },
  /** Humanising: onset nudge (beats) and velocity nudge. */
  jitterBeats: 1 / 64,
  velJitter: 2,
};

/** The settings as text, for cache keys (a change here re-renders every MP3). */
export function shapeSettings() {
  return `shape v1 ${JSON.stringify(SHAPE)}`;
}

const DRUM_CHANNEL = 9;
const CC_EXPRESSION = 11;

/**
 * @typedef {{ tick: number, bytes: Uint8Array, kind: 'meta' | 'sysex' | 'chan' }} Event
 *   `bytes` is the whole message: for a channel event the status byte and its
 *   data; for a meta event FF, type and the data (no length); for sysex the
 *   status and payload (no length).
 */

/**
 * Parse a Standard MIDI File into per-track events with absolute ticks.
 *
 * @param {Uint8Array} buf
 * @returns {{ format: number, division: number, tracks: Event[][] }}
 */
export function parseSmf(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const str = (o, n) => String.fromCharCode(...buf.subarray(o, o + n));
  if (str(0, 4) !== 'MThd') throw new Error('not a MIDI file');
  const headerLen = dv.getUint32(4);
  const format = dv.getUint16(8);
  const ntracks = dv.getUint16(10);
  const division = dv.getUint16(12);
  if (division & 0x8000) throw new Error('SMPTE time division is not supported');
  const tracks = [];
  let off = 8 + headerLen;
  for (let t = 0; t < ntracks && off + 8 <= buf.length; t++) {
    const len = dv.getUint32(off + 4);
    const isTrack = str(off, 4) === 'MTrk';
    const end = off + 8 + len;
    let p = off + 8;
    off = end;
    if (!isTrack) continue;
    const readVar = () => {
      let v = 0;
      for (;;) {
        const b = buf[p++];
        v = (v << 7) | (b & 0x7f);
        if (!(b & 0x80)) return v;
      }
    };
    /** @type {Event[]} */
    const events = [];
    let tick = 0;
    let status = 0;
    while (p < end) {
      const delta = readVar();
      const b = buf[p];
      if (b === 0xff) {
        const type = buf[p + 1];
        p += 2;
        const n = readVar();
        // LilyPond writes a large bogus delta on some track-name events; it
        // carries no musical time (see midi.js), so it is not added.
        if (type !== 0x03) tick += delta;
        events.push({ tick, kind: 'meta', bytes: Uint8Array.from([0xff, type, ...buf.subarray(p, p + n)]) });
        p += n;
        continue;
      }
      tick += delta;
      if (b === 0xf0 || b === 0xf7) {
        p++;
        const n = readVar();
        events.push({ tick, kind: 'sysex', bytes: Uint8Array.from([b, ...buf.subarray(p, p + n)]) });
        p += n;
        continue;
      }
      if (b & 0x80) {
        status = b;
        p++;
      }
      const kind = status & 0xf0;
      const n = kind === 0xc0 || kind === 0xd0 ? 1 : 2;
      events.push({ tick, kind: 'chan', bytes: Uint8Array.from([status, ...buf.subarray(p, p + n)]) });
      p += n;
    }
    tracks.push(events);
  }
  return { format, division, tracks };
}

function varLen(v) {
  const out = [v & 0x7f];
  while ((v >>= 7) > 0) out.unshift((v & 0x7f) | 0x80);
  return out;
}

/** Event order at one tick: meta and controllers first, note-offs before note-ons. */
function rank(e) {
  if (e.kind !== 'chan') return 0;
  const kind = e.bytes[0] & 0xf0;
  if (kind === 0x80 || (kind === 0x90 && e.bytes[2] === 0)) return 2;
  if (kind === 0x90) return 3;
  return 1;
}

/**
 * Write a Standard MIDI File (format 1, no running status).
 *
 * @param {{ format: number, division: number, tracks: Event[][] }} smf
 * @returns {Buffer}
 */
export function writeSmf({ division, tracks }) {
  const chunks = [];
  for (const events of tracks) {
    const sorted = events.map((e, i) => ({ e, i })).sort((a, b) => a.e.tick - b.e.tick || rank(a.e) - rank(b.e) || a.i - b.i);
    const body = [];
    let tick = 0;
    for (const { e } of sorted) {
      body.push(...varLen(Math.max(0, e.tick - tick)));
      tick = Math.max(tick, e.tick);
      if (e.kind === 'meta') body.push(e.bytes[0], e.bytes[1], ...varLen(e.bytes.length - 2), ...e.bytes.subarray(2));
      else if (e.kind === 'sysex') body.push(e.bytes[0], ...varLen(e.bytes.length - 1), ...e.bytes.subarray(1));
      else body.push(...e.bytes);
    }
    const head = Buffer.alloc(8);
    head.write('MTrk', 0, 'ascii');
    head.writeUInt32BE(body.length, 4);
    chunks.push(head, Buffer.from(body));
  }
  const header = Buffer.alloc(14);
  header.write('MThd', 0, 'ascii');
  header.writeUInt32BE(6, 4);
  header.writeUInt16BE(1, 8);
  header.writeUInt16BE(tracks.length, 10);
  header.writeUInt16BE(division, 12);
  return Buffer.concat([header, ...chunks]);
}

/** A small deterministic generator (mulberry32), returning 0..1. */
export function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The time signatures in effect, from every track's meta events, in order.
 *
 * @param {Event[][]} tracks
 * @param {number} division
 * @returns {{ tick: number, num: number, den: number, barTicks: number, beatTicks: number, beats: number }[]}
 */
export function timeSignatures(tracks, division) {
  const sigs = [];
  for (const events of tracks) {
    for (const e of events) {
      if (e.kind === 'meta' && e.bytes[1] === 0x58 && e.bytes.length >= 4) sigs.push(meter(e.tick, e.bytes[2], 1 << e.bytes[3], division));
    }
  }
  sigs.sort((a, b) => a.tick - b.tick);
  if (!sigs.length || sigs[0].tick > 0) sigs.unshift(meter(0, 4, 4, division));
  return sigs;
}

function meter(tick, num, den, division) {
  const unit = (division * 4) / den;
  const compound = num > 3 && num % 3 === 0 && den >= 8;
  const beatTicks = compound ? unit * 3 : unit;
  return { tick, num, den, barTicks: unit * num, beatTicks, beats: compound ? num / 3 : num };
}

/**
 * Where a tick falls in its bar: 'down' (beat 1), 'strong' (the other strong
 * beat of an even meter with more than two beats), 'beat' or 'off'.
 *
 * @param {number} tick
 * @param {ReturnType<typeof timeSignatures>} sigs
 */
export function beatClass(tick, sigs) {
  let sig = sigs[0];
  for (const s of sigs) if (s.tick <= tick) sig = s;
  const pos = (tick - sig.tick) % sig.barTicks;
  const tol = 2;
  const near = (x, y) => Math.abs(x - y) <= tol;
  if (near(pos, 0) || near(pos, sig.barTicks)) return 'down';
  const beat = pos / sig.beatTicks;
  const idx = Math.round(beat);
  if (!near(pos, idx * sig.beatTicks)) return 'off';
  return sig.beats > 2 && sig.beats % 2 === 0 && idx === sig.beats / 2 ? 'strong' : 'beat';
}

/**
 * Shape a band MIDI for playback (see the top of this file).
 *
 * @param {Uint8Array} buf
 * @param {typeof SHAPE} [cfg]
 * @returns {Buffer}
 */
export function shapeMidi(buf, cfg = SHAPE) {
  const smf = parseSmf(buf);
  const { division, tracks } = smf;
  const sigs = timeSignatures(tracks, division);
  const beatAt = (tick) => {
    let sig = sigs[0];
    for (const s of sigs) if (s.tick <= tick) sig = s;
    return sig.beatTicks;
  };

  /** @typedef {{ track: number, on: Event, off: Event | null, tick: number, end: number, ch: number, key: number, vel: number }} Note */
  /** @type {Note[]} */
  const notes = [];
  tracks.forEach((events, track) => {
    /** @type {Map<number, Note[]>} */
    const open = new Map();
    for (const e of events) {
      if (e.kind !== 'chan') continue;
      const kind = e.bytes[0] & 0xf0;
      const ch = e.bytes[0] & 0x0f;
      const key = e.bytes[1];
      const k = (ch << 8) | key;
      if (kind === 0x90 && e.bytes[2] > 0) {
        const n = { track, on: e, off: null, tick: e.tick, end: e.tick, ch, key, vel: e.bytes[2] };
        notes.push(n);
        if (!open.has(k)) open.set(k, []);
        open.get(k).push(n);
      } else if (kind === 0x80 || kind === 0x90) {
        const n = open.get(k)?.shift();
        if (n) {
          n.off = e;
          n.end = e.tick;
        }
      }
    }
  });

  // 1 + 2: dynamics and metric accents.
  for (const n of notes) {
    let v = cfg.center + (n.vel - cfg.center) * cfg.expand;
    const cls = beatClass(n.tick, sigs);
    v *= cls === 'down' ? cfg.downbeat : cls === 'strong' ? cfg.strong : cls === 'off' ? cfg.offbeat : 1;
    n.vel = v;
  }

  // 3: phrases, per track.
  tracks.forEach((_, track) => {
    const mine = notes.filter((n) => n.track === track && n.ch !== DRUM_CHANNEL).sort((a, b) => a.tick - b.tick);
    let phrase = [];
    let reach = -Infinity;
    const flush = () => {
      if (phrase.length >= 3) {
        const start = phrase[0].tick;
        const stop = Math.max(...phrase.map((n) => n.end));
        if (stop > start) for (const n of phrase) n.vel *= 1 + cfg.arch * Math.sin((Math.PI * (n.tick - start)) / (stop - start));
      }
      phrase = [];
    };
    for (const n of mine) {
      if (phrase.length && n.tick - reach >= cfg.phraseRest * beatAt(n.tick)) flush();
      phrase.push(n);
      reach = Math.max(reach, n.end);
    }
    flush();
  });

  // 4: long notes alone on their channel bloom through CC 11.
  const byChannel = new Map();
  for (const n of notes) {
    if (!byChannel.has(n.ch)) byChannel.set(n.ch, []);
    byChannel.get(n.ch).push(n);
  }
  const extra = tracks.map(() => /** @type {Event[]} */ ([]));
  for (const [ch, list] of byChannel) {
    if (ch === DRUM_CHANNEL) continue;
    list.sort((a, b) => a.tick - b.tick);
    const longest = Math.max(...list.map((n) => n.end - n.tick));
    extra[list[0].track].push({ tick: 0, kind: 'chan', bytes: Uint8Array.from([0xb0 | ch, CC_EXPRESSION, 127]) });
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const len = n.end - n.tick;
      if (len < cfg.swellMinBeats * beatAt(n.tick)) continue;
      let alone = true;
      for (let j = i - 1; j >= 0 && list[j].tick >= n.tick - longest; j--) if (list[j].end > n.tick) alone = false;
      for (let j = i + 1; j < list.length && list[j].tick < n.end; j++) alone = false;
      if (!alone) continue;
      const { start, peak, end, peakAt, endAt } = cfg.swell;
      const step = Math.max(division / 4, Math.ceil(len / 32));
      for (let t = 0; t < len * endAt; t += step) {
        const f = t / len;
        const value = f <= peakAt ? start + (peak - start) * (f / peakAt) : peak + (end - peak) * ((f - peakAt) / (endAt - peakAt));
        extra[n.track].push({ tick: n.tick + Math.round(t), kind: 'chan', bytes: Uint8Array.from([0xb0 | ch, CC_EXPRESSION, Math.round(value)]) });
      }
      extra[n.track].push({ tick: n.end, kind: 'chan', bytes: Uint8Array.from([0xb0 | ch, CC_EXPRESSION, 127]) });
    }
  }

  // 5: humanising. A chord (notes of one track starting together) moves as one.
  tracks.forEach((_, track) => {
    const rnd = seeded(0x6d626262 + track * 7919);
    const mine = notes.filter((n) => n.track === track && n.ch !== DRUM_CHANNEL).sort((a, b) => a.tick - b.tick);
    let lastTick = -1;
    let shift = 0;
    for (const n of mine) {
      if (n.tick !== lastTick) {
        const span = cfg.jitterBeats * beatAt(n.tick) * (beatClass(n.tick, sigs) === 'down' ? 0.5 : 1);
        shift = Math.round((rnd() + rnd() - 1) * span);
        lastTick = n.tick;
      }
      const len = n.end - n.tick;
      n.tick = Math.max(0, n.tick + shift);
      n.end = n.tick + len;
      n.vel += Math.round((rnd() + rnd() - 1) * cfg.velJitter);
    }
  });
  // A nudged note must still end before the next note of its pitch begins.
  for (const list of byChannel.values()) {
    const byKey = new Map();
    for (const n of list) {
      if (!byKey.has(n.key)) byKey.set(n.key, []);
      byKey.get(n.key).push(n);
    }
    for (const seq of byKey.values()) {
      seq.sort((a, b) => a.tick - b.tick);
      for (let i = 1; i < seq.length; i++) if (seq[i - 1].end > seq[i].tick) seq[i - 1].end = Math.max(seq[i - 1].tick + 1, seq[i].tick);
    }
  }

  for (const n of notes) {
    n.on.tick = n.tick;
    n.on.bytes[2] = Math.max(1, Math.min(127, Math.round(n.vel)));
    if (n.off) n.off.tick = n.end;
  }
  return writeSmf({ format: 1, division, tracks: tracks.map((events, i) => [...events, ...extra[i]]) });
}
