// Practice mixes of a song's shaped band MIDI (from a LilyPond build): one part
// boosted over the band, or the band without that part (to play along with).
// LilyPond's MIDI has a tempo track, then one track per staff of the full
// score in order, so a mix is made by keeping or dropping whole tracks. Each
// half is rendered by fluidsynth with the same sound set and settings as the
// band MP3, mixed here at exact gains, peak-normalised and encoded with lame.

import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { SYNTH_COMMANDS, fluidsynthArgs, pickSoundfont, toolPaths, writeSynthConfig } from './pipeline.js';

const execFileP = promisify(execFile);

/** How much quieter the rest of the band plays in a "boosted" mix, in dB. */
export const BOOST_BAND_DB = -10;

/** lame quality for practice mixes: high-quality VBR (~190 kbps), a bit smaller than the band MP3. */
const MIX_VBR = '2';

/**
 * Split a Standard MIDI File into its header and track chunks.
 *
 * @param {Buffer} buf
 * @returns {{ header: Buffer, tracks: Buffer[] }}
 */
export function midiChunks(buf) {
  if (buf.toString('ascii', 0, 4) !== 'MThd') throw new Error('not a MIDI file');
  const headerEnd = 8 + buf.readUInt32BE(4);
  const tracks = [];
  for (let off = headerEnd; off + 8 <= buf.length; ) {
    const end = off + 8 + buf.readUInt32BE(off + 4);
    if (buf.toString('ascii', off, off + 4) === 'MTrk') tracks.push(buf.subarray(off, end));
    off = end;
  }
  return { header: buf.subarray(0, headerEnd), tracks };
}

/**
 * The MIDI with only some tracks (by chunk index; 0 is the tempo track, which
 * is always kept).
 *
 * @param {Buffer} buf
 * @param {(index: number) => boolean} keep
 * @returns {Buffer}
 */
export function midiSubset(buf, keep) {
  const { header, tracks } = midiChunks(buf);
  const kept = tracks.filter((_, i) => i === 0 || keep(i));
  const h = Buffer.from(header);
  h.writeUInt16BE(1, 8); // format 1: simultaneous tracks
  h.writeUInt16BE(kept.length, 10);
  return Buffer.concat([h, ...kept]);
}

/**
 * A 16-bit PCM WAV's format and where its samples are (no copy).
 *
 * @param {Buffer} wav
 * @returns {{ channels: number, rate: number, buf: Buffer, offset: number, count: number }}
 */
export function wavInfo(wav) {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let channels = 2;
  let rate = 44100;
  let bits = 16;
  for (let off = 12; off + 8 <= wav.length; ) {
    const id = wav.toString('ascii', off, off + 4);
    const size = wav.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      channels = wav.readUInt16LE(body + 2);
      rate = wav.readUInt32LE(body + 4);
      bits = wav.readUInt16LE(body + 14);
    }
    if (id === 'data') {
      if (bits !== 16) throw new Error(`unsupported WAV: ${bits}-bit`);
      return { channels, rate, buf: wav, offset: body, count: Math.floor(Math.min(size, wav.length - body) / 2) };
    }
    off = body + size + (size & 1);
  }
  throw new Error('WAV has no data');
}

/** Linear gain of a level in dB. */
export const dbToGain = (db) => 10 ** (db / 20);

/**
 * Mix WAVs at the given gains into one 16-bit WAV whose peak sits at -1 dBFS
 * (the shorter ones padded with silence). Two passes over the 16-bit samples
 * (peak, then write), so a long song never needs a float copy in memory.
 *
 * @param {{ wav: Buffer, gain: number }[]} inputs  Same channel count and rate.
 * @param {number} [peakTo]
 * @returns {Buffer}
 */
export function mixWavs(inputs, peakTo = 0.891) {
  const ins = inputs.map((x) => ({ ...wavInfo(x.wav), gain: x.gain }));
  const { channels, rate } = ins[0];
  const count = Math.max(...ins.map((x) => x.count));
  const at = (i) => {
    let v = 0;
    for (const x of ins) if (i < x.count) v += x.buf.readInt16LE(x.offset + 2 * i) * x.gain;
    return v;
  };
  let peak = 0;
  for (let i = 0; i < count; i++) peak = Math.max(peak, Math.abs(at(i)));
  const scale = peak > 0 ? (peakTo * 32767) / peak : 1;
  const out = Buffer.alloc(44 + count * 2);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + count * 2, 4);
  out.write('WAVEfmt ', 8, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(at(i) * scale))), 44 + 2 * i);
  return out;
}

/**
 * Render a practice mix of one part.
 *
 * @param {object} opts
 * @param {Buffer} opts.midi           The band MIDI.
 * @param {number} opts.track          The part's track (chunk index, 1 = first staff).
 * @param {'boost'|'minus'} opts.mode
 * @param {string} opts.workDir
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {Promise<string>}  Path of the MP3.
 */
export async function renderPracticeMix({ midi, track, mode, workDir, env }) {
  const { tracks } = midiChunks(midi);
  if (!(track >= 1 && track < tracks.length)) throw new Error(`No track ${track} in this MIDI`);
  const tools = toolPaths(env);
  const soundfont = await pickSoundfont(tools.soundfont);
  await mkdir(workDir, { recursive: true });
  const config = await writeSynthConfig(workDir);
  const render = async (name, buf) => {
    const mid = join(workDir, `${name}.mid`);
    const wav = join(workDir, `${name}.wav`);
    await writeFile(mid, buf);
    await execFileP(tools.fluidsynth, fluidsynthArgs(soundfont, mid, wav, config), { maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000 });
    return readFile(wav);
  };
  const inputs = [{ wav: await render('band', midiSubset(midi, (i) => i !== track)), gain: mode === 'boost' ? dbToGain(BOOST_BAND_DB) : 1 }];
  if (mode === 'boost') inputs.push({ wav: await render('part', midiSubset(midi, (i) => i === track)), gain: 1 });
  const wav = join(workDir, 'mix.wav');
  const mp3 = join(workDir, 'mix.mp3');
  await writeFile(wav, mixWavs(inputs));
  await execFileP(tools.lame, ['--quiet', '-V', MIX_VBR, '-q', '0', wav, mp3], { maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60 * 1000 });
  return mp3;
}

/** The settings a mix depends on, for its cache key. */
export function mixSettings() {
  return `band ${BOOST_BAND_DB} dB · lame -V ${MIX_VBR} · ${fluidsynthArgs('SF', 'MIDI', 'WAV', 'CFG').join(' ')} · ${SYNTH_COMMANDS.trim()}`;
}
